import { randomUUID } from 'node:crypto';
import { APIError, type Access, type CollectionBeforeChangeHook, type CollectionBeforeOperationHook, type CollectionConfig, type PayloadRequest, type Where } from 'payload';
import { boundPublicReads, canReview, hasRole, isAdmin, isStaff, nonEmpty, publishedArticleWhere, roles, validHTTPURL, validateURL } from './access';
import { decodePublicSummary, groupPublicArticles, matchingPublicSummaryPair, type PublicArticleSummary } from './public-articles';
import { markArticleChange, markArticleDelete } from './public-content';
import { canonicalRelationshipID, canonicalRelationshipIDs, MAX_ARTICLE_AUTHORS, sameEditorialRelations, validateEditorialRelations, type EditorialRelations } from './editorial-relations';
import { bodyRoles, entityTypes, MAX_RELATED_ARTICLES, pageTypes, siteTypes, validateStructureRelations } from './structure-relations';
import { articleEditor } from './article-editor';
import { richTextPlain, sanitizeRichText } from '../lib/rich-text';

const PAIR_CHECK_PAGE = 100;
/** Only what pairing compares: identity, structure, array lengths and source URLs. Article text, facts,
 * rich-text content and source titles stay in the database; public readers decode and validate them. */
const pairCheckSelect = {
  id: true, _status: true, reviewStatus: true, locale: true, translationKey: true, section: true, slug: true,
  period: true, kind: true, image: true, pageType: true, isSectionHome: true, categoryRef: true, authors: true,
  facts: { id: true }, body: { id: true }, sources: { url: true },
} as const;
type PairIdentity = PublicArticleSummary & { facts: number; body: number; sources: string[] };

function pairIdentity(doc: unknown): PairIdentity {
  const invalid = () => { throw new Error('CMS returned an invalid approved article. Editorial data repair is required.'); };
  if (!doc || typeof doc !== 'object') return invalid();
  const value = doc as Record<string, unknown>;
  const rows = (key: string) => (Array.isArray(value[key]) ? value[key] as unknown[] : value[key] == null ? [] : invalid());
  // Summary fields that are not selected here are optional to the decoder; give it neutral placeholders.
  const summary = decodePublicSummary({ ...value, title: '-', summary: '-', category: '-' });
  const sources = rows('sources').map((row) => (row && typeof row === 'object' && typeof (row as { url?: unknown }).url === 'string'
    ? (row as { url: string }).url : invalid()));
  return { ...summary, facts: rows('facts').length, body: rows('body').length, sources };
}

function samePairStructure(ar: PairIdentity, en: PairIdentity): boolean {
  return matchingPublicSummaryPair(ar, en) && ar.facts === en.facts && ar.body === en.body && ar.body > 0
    && ar.sources.length === en.sources.length && ar.sources.length > 0
    && ar.sources.every((url, index) => url === en.sources[index]);
}

/** One pair check per request: relationship population (parent, related, rich-text links) and multi-page
 * public reads that share a req reuse it. A new request always runs a new check.
 * Payload wraps the request in proxies per operation (isolateObjectProperty for transactionID), so object
 * identity differs between pages and populations of one read. The proxies forward other properties to the
 * original request, so the check is stored on it under a symbol rather than in a WeakMap keyed by identity. */
const PAIR_CHECK = Symbol.for('kingdomsaudi.article-pair-check');
type PairCheckHolder = { [PAIR_CHECK]?: Promise<Where> };

export const readPairedArticles: Access = async ({ req }) => {
  if (hasRole(req, roles)) return true;
  const holder = req as PayloadRequest & PairCheckHolder;
  let check = holder[PAIR_CHECK];
  if (!check) {
    const pending = eligiblePairs(req);
    holder[PAIR_CHECK] = check = pending;
    pending.catch(() => { if (holder[PAIR_CHECK] === pending) delete holder[PAIR_CHECK]; });
  }
  return check;
};

async function eligiblePairs(req: PayloadRequest): Promise<Where> {
  const articles: PairIdentity[] = [];
  const editorial = new Map<string, EditorialRelations>();
  for (let page = 1; ; page += 1) {
    // Intentional, server-only adapter read: main documents, fixed publication
    // predicate, explicit projection, no client where/context override and no
    // relationship population. It cannot recurse into collection access/hooks.
    // Only eligible IDs escape this check, never the raw adapter documents.
    // pagination: false skips Payload's COUNT(*); a short page ends the loop.
    const result = await req.payload.db.find<unknown>({
      collection: 'articles', req, where: publishedArticleWhere,
      draftsEnabled: false, joins: false, pagination: false, limit: PAIR_CHECK_PAGE, page, sort: 'id',
      select: pairCheckSelect,
    });
    for (const doc of result.docs) {
      const article = pairIdentity(doc);
      const relations = { categoryRef: (doc as Record<string, unknown>).categoryRef, authors: (doc as Record<string, unknown>).authors };
      canonicalRelationshipID(relations.categoryRef);
      canonicalRelationshipIDs(relations.authors);
      editorial.set(String(article.id), relations);
      articles.push(article);
    }
    if (result.docs.length < PAIR_CHECK_PAGE) break;
  }
  const ids: (number | string)[] = [];
  for (const pair of groupPublicArticles(articles).values()) {
    const ar = pair.find((article) => article.locale === 'ar');
    const en = pair.find((article) => article.locale === 'en');
    if (pair.length === 2 && ar && en && samePairStructure(ar, en)
      && sameEditorialRelations(editorial.get(String(ar.id)) ?? {}, editorial.get(String(en.id)) ?? {})) ids.push(ar.id, en.id);
  }
  // Retain the status predicate on the actual read too. Never cache this result across requests:
  // a later request must immediately notice either translation being unpublished.
  // An empty Where result means an empty public inventory, not a forbidden CMS.
  // Returning false would make Payload's default Local API throw a 403 here.
  return { and: [publishedArticleWhere, { id: { in: ids } }] };
}

// Historical constant retained only for the (unused) exhaustive-migration case;
// the actual set of valid sections is now the `sections` collection, resolved
// dynamically in enforceArticleWorkflow via req.payload. Do not reintroduce a
// second hardcoded list; that caused divergent validation before this change.
const reviewStates = ['draft', 'factual-review', 'translation-review', 'approved'];
const substantiveFields = [
  'locale', 'translationKey', 'section', 'slug', 'title', 'summary', 'category', 'period',
  'kind', 'featured', 'image', 'imageAlt', 'facts', 'body', 'sources', 'categoryRef', 'authors',
  'seoTitle', 'seoDescription', 'canonicalURL', 'noIndex', 'entityType', 'siteType', 'pageType', 'isSectionHome', 'parent', 'related',
];

/** A body row is complete with a heading and either formatted or plain text. */
export function completeBodyRow(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const { heading, text, content } = row as Record<string, unknown>;
  return nonEmpty(heading) && (nonEmpty(text) || richTextPlain(sanitizeRichText(content)).length > 0);
}
const approvalIntent = new WeakMap<object, boolean>();

// Payload normally saves draft=true only into versions, leaving the old public
// document live. This encyclopedia intentionally persists every edit to the main
// document too, so unpublishing and unique constraints take effect immediately.
export const persistEditorialDraft: CollectionBeforeOperationHook = ({ args, operation, req }) => {
  if ((operation === 'create' || operation === 'update') && 'data' in args) {
    // beforeValidate later merges omitted fields from the original document.
    // Capture intent before that happens: an inherited approved value is not approval.
    approvalIntent.set(req, args.data?.reviewStatus === 'approved');
    if (args.draft && args.data && args.data._status !== 'published') args.data._status = 'draft';
    args.draft = false;
  }
  if (operation === 'restoreVersion') {
    approvalIntent.set(req, false);
    if (!canReview(req)) throw new APIError('Only reviewers and administrators may restore versions.', 403);
    if ('draft' in args && args.draft) {
      throw new APIError('Draft-only version restore is disabled. Use normal restore; editorial validation still applies.', 400);
    }
  }
  return args;
};

// Ignore Payload row IDs and populated relationship shapes when comparing content.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id')
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function contentChanged(data: Record<string, unknown>, original: Record<string, unknown>): boolean {
  return substantiveFields.some((key) => {
    if (!(key in data)) return false;
    const normalize = (value: unknown) => key === 'categoryRef' || key === 'parent' ? canonicalRelationshipID(value)
      : key === 'authors' || key === 'related' ? canonicalRelationshipIDs(value)
      : key === 'image' && value && typeof value === 'object' && 'id' in value
      ? value.id : canonical(value);
    return JSON.stringify(normalize(data[key])) !== JSON.stringify(normalize(original[key]));
  });
}

function requirePublishable(doc: Record<string, unknown>) {
  for (const field of ['title', 'summary', 'category', 'slug', 'translationKey']) {
    if (!nonEmpty(doc[field])) throw new APIError(`${field} is required for approval.`, 400);
  }
  if (!Array.isArray(doc.body) || !doc.body.length || doc.body.some((row) => !completeBodyRow(row))) {
    throw new APIError('Approval requires at least one complete body section (heading and text).', 400);
  }
  if (!Array.isArray(doc.sources) || !doc.sources.length || doc.sources.some((row) => !nonEmpty(row?.title) || !validHTTPURL(row?.url))) {
    throw new APIError('Approval requires at least one source with a title and HTTP(S) URL.', 400);
  }
  if (Array.isArray(doc.facts) && doc.facts.some((row) => !nonEmpty(row?.label) || !nonEmpty(row?.value))) {
    throw new APIError('Complete or remove empty fact rows before approval.', 400);
  }
}

export const enforceArticleWorkflow: CollectionBeforeChangeHook = async ({ data, originalDoc, req }) => {
  if (!hasRole(req, roles)) throw new APIError('An editorial account is required.', 403);
  const original = originalDoc ?? {};
  const merged = { ...original, ...data };
  if (!['ar', 'en'].includes(merged.locale)) throw new APIError('Locale must be ar or en.', 400);
  if (data.section !== undefined && data.section !== original.section) {
    if (!nonEmpty(data.section)) throw new APIError('Invalid section.', 400);
    const match = await req.payload.count({
      collection: 'sections', overrideAccess: false, user: req.user, req, where: { slug: { equals: data.section } },
    });
    if (match.totalDocs !== 1) throw new APIError('Invalid section. Choose an existing encyclopedia section.', 400);
  } else if (!nonEmpty(merged.section)) {
    throw new APIError('Invalid section.', 400);
  }
  if (!nonEmpty(merged.slug) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(merged.slug)) {
    throw new APIError('Use a lowercase ASCII slug with single hyphens.', 400);
  }
  if (!nonEmpty(merged.translationKey) || merged.translationKey.length > 160) {
    throw new APIError('A translation key of 1–160 characters is required.', 400);
  }
  if (original.translationKey && data.translationKey !== undefined && data.translationKey !== original.translationKey) {
    throw new APIError('Translation keys are stable and cannot be changed after creation.', 400);
  }
  if (!reviewStates.includes(merged.reviewStatus)) throw new APIError('Invalid review status.', 400);
  if (!['draft', 'published'].includes(merged._status ?? 'draft')) throw new APIError('Invalid publication status.', 400);

  const reviewer = canReview(req);
  const changed = Boolean(originalDoc) && contentChanged(data, original);
  const wasReviewed = original.reviewStatus === 'approved' || original._status === 'published';
  const explicitApproval = data.reviewStatus === 'approved' && reviewer && approvalIntent.get(req) === true;

  if (data.reviewStatus === 'approved' && !reviewer && original.reviewStatus !== 'approved') {
    throw new APIError('Only a reviewer or administrator can approve an article.', 403);
  }
  // A save from a published document's editor UI can carry the old status.
  // Such edits must unpublish, never silently preserve approval.
  if (changed && wasReviewed && !explicitApproval) {
    data.reviewStatus = 'draft';
    data._status = 'draft';
  } else if (data._status === 'published' && !reviewer && original._status !== 'published') {
    throw new APIError('Only a reviewer or administrator can publish an article.', 403);
  }

  const next = { ...original, ...data };
  if (next.reviewStatus !== 'approved') {
    data.reviewedBy = null;
    data.reviewedAt = null;
    if (next._status === 'published') {
      if (data._status === 'published' && reviewer) throw new APIError('Approve the article before publishing.', 400);
      data._status = 'draft';
    }
  } else if (explicitApproval) {
    requirePublishable(next);
    data.reviewedBy = req.user!.id;
    data.reviewedAt = new Date().toISOString();
  } else {
    // Audit fields can never be supplied by a client or preserved from a forged version.
    data.reviewedBy = original.reviewedBy;
    data.reviewedAt = original.reviewedAt;
  }
  if ((data._status ?? original._status) === 'published') {
    requirePublishable({ ...next, ...data });
    if (!(data.reviewedBy ?? original.reviewedBy) || !(data.reviewedAt ?? original.reviewedAt)) {
      throw new APIError('Explicit reviewer approval is required before publishing.', 400);
    }
  }
  return data;
};

export const Articles: CollectionConfig = {
  slug: 'articles',
  labels: { singular: { ar: 'صفحة', en: 'Page' }, plural: { ar: 'الصفحات', en: 'Pages' } },
  admin: {
    group: { ar: 'المحتوى', en: 'Content' },
    useAsTitle: 'title',
    defaultColumns: ['title', 'locale', 'section', 'pageType', 'reviewStatus', '_status'],
    description: { ar: 'صفحة لكل لغة. اجعل الصفحة رئيسية داخل القسم أو فرعية تتبع صفحة رئيسية، واربط الترجمتين بمفتاح ترجمة وقسم ورابط واحد.', en: 'One page per language. Make it a main page in its section or a child page under a main page, and match translation key, section and slug between translations.' },
  },
  access: {
    create: isStaff, update: isStaff, delete: isAdmin,
    read: readPairedArticles,
    readVersions: isStaff,
  },
  versions: { drafts: true, maxPerDoc: 50 },
  indexes: [
    { fields: ['slug', 'locale', 'section'], unique: true },
    { fields: ['translationKey', 'locale'], unique: true },
  ],
  hooks: {
    beforeOperation: [persistEditorialDraft, boundPublicReads], beforeValidate: [validateEditorialRelations, validateStructureRelations], beforeChange: [enforceArticleWorkflow],
    afterChange: [markArticleChange], afterDelete: [markArticleDelete],
  },
  fields: [
    { name: 'title', label: { ar: 'عنوان الصفحة', en: 'Page title' }, type: 'text', required: true },
    { name: 'locale', label: { ar: 'لغة الصفحة', en: 'Page language' }, type: 'select', required: true, defaultValue: 'ar', options: [{ value: 'ar', label: { ar: 'العربية', en: 'Arabic' } }, { value: 'en', label: { ar: 'الإنجليزية', en: 'English' } }], index: true },
    {
      name: 'translationKey', label: { ar: 'مفتاح ربط الترجمة', en: 'Translation key' }, type: 'text', required: true, defaultValue: () => randomUUID(), maxLength: 160,
      admin: { description: { ar: 'يُولّد تلقائيًا. انسخ مفتاح الصفحة الأصلية عند إنشاء ترجمتها؛ لا يتغير بعد الحفظ.', en: 'Generated automatically. Copy the original page key when creating its translation; immutable after saving.' } },
    },
    {
      name: 'pageType', label: { ar: 'نوع الصفحة', en: 'Page type' }, type: 'select', required: true, defaultValue: 'main', index: true,
      options: pageTypes.map(value => ({ value, label: value === 'main'
        ? { ar: 'صفحة رئيسية', en: 'Main page' }
        : { ar: 'صفحة فرعية', en: 'Child page' } })),
      admin: { description: { ar: 'الرئيسية صفحة مستقلة داخل القسم. الفرعية تتبع صفحة رئيسية وتظهر ضمن روابطها.', en: 'A main page stands on its own in the section. A child page belongs to a main page and appears among its links.' } },
    },
    {
      name: 'isSectionHome', label: { ar: 'صفحة القسم الرئيسية', en: 'Section home page' }, type: 'checkbox', defaultValue: false, index: true,
      admin: { description: { ar: 'اجعل هذه الصفحة واجهة القسم على /القسم. صفحة رئيسية واحدة فقط لكل قسم ولغة.', en: 'Make this page the section landing page at /section. Only one main page per section and language.' } },
    },
    {
      // A plain text field storing the section's stable slug — not a select
      // enum and not a relationship. This keeps every public read path
      // (decodePublicArticle, mergePair, JSON-LD, entryPath) working with a
      // simple string, while enforceArticleWorkflow validates it dynamically
      // against the sections collection below. Converting this to a Postgres
      // enum or a relationship column is a separate, riskier structural
      // migration that was deliberately not done here.
      name: 'section', label: { ar: 'القسم', en: 'Section' }, type: 'text', required: true, index: true,
      admin: {
        description: { ar: 'أدخل رابط القسم (slug) كما هو مسجَّل في «أقسام الموسوعة». يحدّد مسار المقال في الموقع العام.', en: 'Enter the section’s slug exactly as registered under Encyclopedia sections. Determines the article’s public URL path.' },
        components: { Field: '/components/admin/section-picker#SectionPicker' },
      },
    },
    // Public: the linked subsection's names label the article in section tabs and the header dropdown.
    { name: 'categoryRef', label: { ar: 'القسم الفرعي (التصنيف المرتبط)', en: 'Subsection (linked category)' }, type: 'relationship', relationTo: 'categories', maxDepth: 1,
      admin: { description: { ar: 'اختر قسمًا فرعيًا من قسم المقال، ويجب أن يتطابق في الترجمتين. يحل اسمه محل نص «التصنيف» في الموقع العام.', en: 'Choose a subsection of this section; it must match in both translations. Its name replaces the “Category” text on the public site.' } } },
    { name: 'authors', label: { ar: 'الكتّاب', en: 'Authors' }, type: 'relationship', relationTo: 'authors', hasMany: true, maxRows: MAX_ARTICLE_AUTHORS, maxDepth: 0,
      access: { read: ({ req }) => hasRole(req, roles) }, admin: { description: { ar: 'ملفات الكتّاب مستقلة عن حسابات الدخول. حافظ على ترتيبهم نفسه في الترجمتين.', en: 'Author profiles are separate from login accounts. Keep the same order in both translations.' } } },
    {
      name: 'slug', label: { ar: 'الرابط المختصر', en: 'Slug' }, type: 'text', required: true,
      validate: (value: unknown) => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
        || 'استخدم أحرفًا لاتينية صغيرة وأرقامًا بصيغة ASCII، تفصل بينها شرطات مفردة. / Use lowercase ASCII letters/numbers separated by single hyphens.',
    },
    { name: 'summary', label: { ar: 'الملخص', en: 'Summary' }, type: 'textarea' },
    { name: 'category', label: { ar: 'اسم التصنيف المعروض للزائر', en: 'Public category label' }, type: 'text', admin: { description: { ar: 'نص مراجع بلغة المقال. تعديل مكتبة التصنيفات لا يغيّره تلقائيًا.', en: 'Reviewed text in the article language. Category library edits do not automatically change it.' } } },
    { name: 'period', label: { ar: 'الفترة الزمنية', en: 'Period' }, type: 'text' },
    { name: 'kind', label: { ar: 'نوع الشخصية', en: 'Person type' }, type: 'select', options: [{ value: 'ruler', label: { ar: 'حاكم', en: 'Ruler' } }, { value: 'notable', label: { ar: 'شخصية بارزة', en: 'Notable person' } }] },
    { name: 'featured', label: { ar: 'مقال مميز', en: 'Featured article' }, type: 'checkbox', defaultValue: false },
    {
      type: 'collapsible', label: { ar: 'البنية والترابط', en: 'Structure and links' },
      admin: { description: { ar: 'حدّد الصفحة الأم للصفحة الفرعية، والصفحات المرتبطة بها. اربط الصفحة بصفحات بلغتها نفسها، وطابق الترجمتين.', en: 'Set the parent of a child page and its related pages. Link to pages in the same language and match both translations.' } },
      fields: [
        { name: 'entityType', label: { ar: 'نوع الكيان', en: 'Entity type' }, type: 'select', index: true, options: entityTypes.map(value => ({ value, label: {
          region: { ar: 'منطقة إدارية', en: 'Administrative region' }, governorate: { ar: 'محافظة', en: 'Governorate' }, city: { ar: 'مدينة', en: 'City' },
          site: { ar: 'موقع', en: 'Site' }, person: { ar: 'شخصية', en: 'Person' }, event: { ar: 'حقبة أو حدث', en: 'Period or event' }, topic: { ar: 'موضوع', en: 'Topic' },
        }[value] })) },
        { name: 'siteType', label: { ar: 'نوع الموقع', en: 'Site type' }, type: 'select', admin: { condition: (data) => data?.entityType === 'site' }, options: siteTypes.map(value => ({ value, label: {
          historical: { ar: 'تاريخي', en: 'Historical' }, religious: { ar: 'ديني', en: 'Religious' }, tourism: { ar: 'سياحي', en: 'Tourism' }, nature: { ar: 'طبيعي', en: 'Natural' }, museum: { ar: 'متحف', en: 'Museum' },
        }[value] })) },
        { name: 'parent', label: { ar: 'الصفحة الرئيسية (الأم)', en: 'Parent main page' }, type: 'relationship', relationTo: 'articles', index: true, maxDepth: 1,
          admin: { condition: (data) => data?.pageType === 'child', description: { ar: 'الصفحة الرئيسية التي تتبع لها هذه الصفحة الفرعية. يجب أن تكون بلغة الصفحة نفسها.', en: 'The main page this child page belongs to. It must be in the same language.' } } },
        { name: 'related', label: { ar: 'صفحات مرتبطة', en: 'Related pages' }, type: 'relationship', relationTo: 'articles', hasMany: true, maxRows: MAX_RELATED_ARTICLES, maxDepth: 1,
          admin: { description: { ar: 'صفحات ذات صلة تظهر روابطها في الاتجاهين تلقائيًا.', en: 'Related pages. Links are shown in both directions automatically.' } } },
      ],
    },
    { name: 'image', label: { ar: 'الصورة', en: 'Image' }, type: 'relationship', relationTo: 'media' },
    { name: 'imageAlt', label: { ar: 'النص البديل للصورة', en: 'Image alternative text' }, type: 'text', admin: { description: { ar: 'صِف الصورة نفسها بكل لغة. إذا لم يتوفر الوصفان، يستخدم الموقع العام صورة سياقية موضّحة بصفتها هذه، ولا يستخدم عنوان المقال مطلقًا كنص بديل.', en: 'Describe the same image in each language. Without both descriptions, the public site uses a labeled contextual photograph, never the article title as alt text.' } } },
    { name: 'facts', label: { ar: 'معلومات موجزة', en: 'Facts' }, type: 'array', fields: [{ name: 'label', label: { ar: 'عنوان المعلومة', en: 'Fact label' }, type: 'text' }, { name: 'value', label: { ar: 'قيمة المعلومة', en: 'Fact value' }, type: 'text' }] },
    { name: 'body', label: { ar: 'محتوى المقال', en: 'Article body' }, type: 'array', fields: [
      { name: 'heading', label: { ar: 'العنوان الفرعي', en: 'Heading' }, type: 'text' },
      { name: 'role', label: { ar: 'دور القسم', en: 'Section role' }, type: 'select', options: bodyRoles.map(value => ({ value, label: {
        overview: { ar: 'نظرة عامة', en: 'Overview' }, administration: { ar: 'التقسيم الإداري', en: 'Administration' }, geography: { ar: 'الجغرافيا', en: 'Geography' },
        history: { ar: 'التاريخ والتطور', en: 'History' }, antiquities: { ar: 'الآثار والمواقع التاريخية', en: 'Antiquities and historic sites' }, heritage: { ar: 'التراث والعادات', en: 'Heritage and customs' },
        religious: { ar: 'الأماكن الدينية', en: 'Religious sites' }, culture: { ar: 'الحركة الثقافية', en: 'Culture' }, economy: { ar: 'الاقتصاد', en: 'Economy' },
        nature: { ar: 'الطبيعة والحياة الفطرية', en: 'Nature and wildlife' }, tourism: { ar: 'السياحة', en: 'Tourism' }, services: { ar: 'الخدمات والتنمية', en: 'Services and development' },
      }[value] })), admin: { description: { ar: 'اختياري. يضع القوائم التلقائية (المحافظات، المواقع، الشخصيات) بجانب القسم المناسب في صفحة المنطقة.', en: 'Optional. Places automatic lists (governorates, sites, people) beside the matching section on hub pages.' } } },
      { name: 'content', label: { ar: 'النص المنسّق', en: 'Formatted text' }, type: 'richText', editor: articleEditor,
        admin: { description: { ar: 'يدعم العناوين والقوائم والاقتباس والروابط الداخلية لمقالات منشورة والخارجية. يُعرض بدل النص البسيط إذا مُلئ.', en: 'Headings, lists, quotes, internal links to published articles and external links. Shown instead of plain text when filled.' } } },
      { name: 'text', label: { ar: 'النص البسيط', en: 'Plain text' }, type: 'textarea', admin: { description: { ar: 'للمقالات السابقة. استخدم النص المنسّق للمحتوى الجديد.', en: 'For existing articles. Use formatted text for new content.' } } },
    ] },
    {
      name: 'sources', label: { ar: 'المصادر', en: 'Sources' }, type: 'array',
      admin: { description: { ar: 'استشهادات عامة؛ انسخ المراجع المتحقق منها من مكتبة المصادر الخاصة. حافظ على ترتيب الروابط نفسه في الترجمتين.', en: 'Public citations; copy verified references from the private source library. Match URL order between translations.' } },
      fields: [{ name: 'title', label: { ar: 'عنوان المصدر', en: 'Source title' }, type: 'text' }, { name: 'url', label: { ar: 'رابط المصدر', en: 'Source URL' }, type: 'text', validate: (value: unknown) => !value || validateURL(value) }],
    },
    { name: 'reviewStatus', label: { ar: 'مرحلة المراجعة', en: 'Review stage' }, type: 'select', defaultValue: 'draft', required: true, options: [
      { value: 'draft', label: { ar: 'مسودة', en: 'Draft' } }, { value: 'factual-review', label: { ar: 'مراجعة المعلومات', en: 'Factual review' } },
      { value: 'translation-review', label: { ar: 'مراجعة الترجمة', en: 'Translation review' } }, { value: 'approved', label: { ar: 'معتمد', en: 'Approved' } },
    ], index: true },
    { name: 'reviewedBy', label: { ar: 'اعتمده', en: 'Reviewed by' }, type: 'relationship', relationTo: 'users', admin: { readOnly: true }, access: { create: () => false, update: () => false, read: ({ req }) => hasRole(req, roles) } },
    { name: 'reviewedAt', label: { ar: 'تاريخ الاعتماد', en: 'Reviewed at' }, type: 'date', admin: { readOnly: true }, access: { create: () => false, update: () => false } },
    {
      type: 'collapsible', label: { ar: 'تحسين محركات البحث (SEO)', en: 'Search engine optimization (SEO)' },
      admin: { description: { ar: 'حقول اختيارية تظهر للعامة وتخضع لإعادة الاعتماد عند تعديلها. اترك العنوان والوصف فارغين لاستخدام عنوان المقال وملخصه.', en: 'Optional public fields; changes require renewed approval. Leave title and description blank to use the article title and summary.' } },
      fields: [
        { name: 'seoGuidance', type: 'ui', admin: { components: { Field: '/components/admin/seo-guidance#ArticleSEO' } } },
        {
          name: 'seoTitle', label: { ar: 'عنوان تحسين الظهور (SEO)', en: 'SEO title' }, type: 'text', maxLength: 70,
          admin: { description: { ar: 'يظهر في نتائج البحث وعلامة تبويب المتصفح. اتركه فارغًا لاستخدام عنوان المقال. الطول المثالي أقل من 60 حرفًا.', en: 'Shown in search results and the browser tab. Leave blank to use the article title. Aim for under 60 characters.' } },
        },
        {
          name: 'seoDescription', label: { ar: 'وصف تحسين الظهور (SEO)', en: 'SEO description' }, type: 'textarea', maxLength: 160,
          admin: { description: { ar: 'ملخص قصير يظهر تحت العنوان في نتائج البحث. اتركه فارغًا لاستخدام الملخص. الطول المثالي أقل من 155 حرفًا.', en: 'A short summary shown under the title in search results. Leave blank to use the summary. Aim for under 155 characters.' } },
        },
        {
          name: 'canonicalURL', label: { ar: 'الرابط الأساسي (Canonical)', en: 'Canonical URL' }, type: 'text',
          validate: (value: unknown) => !value || validateURL(value),
          admin: { description: { ar: 'اتركه فارغًا في العادة. استخدمه فقط عند وجود نسخة مطابقة للمحتوى على رابط آخر ينبغي أن يتصدّرها هذا الرابط في الفهرسة.', en: 'Leave blank in most cases. Use only when an equivalent copy exists elsewhere and this URL should be treated as authoritative for indexing.' } },
        },
        {
          name: 'noIndex', label: { ar: 'استثناء من الفهرسة', en: 'Exclude from indexing' }, type: 'checkbox', defaultValue: false,
          admin: { description: { ar: 'فعّله لمنع محركات البحث من فهرسة هذا المقال دون إخفائه عن الزوار.', en: 'Enable to prevent search engines from indexing this article without hiding it from visitors.' } },
        },
      ],
    },
  ],
};