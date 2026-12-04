import { APIError, type CollectionBeforeValidateHook, type Where } from 'payload';
import { canonicalRelationshipID } from './editorial-relations';

export const MAX_RELATED_ARTICLES = 20;
export const MAX_HIERARCHY_DEPTH = 4;
/** `main` pages are top-level pages in their section; `child` pages belong to a main page. */
export const pageTypes = ['main', 'child'] as const;
export const entityTypes = ['region', 'governorate', 'city', 'site', 'person', 'event', 'topic'] as const;
export const siteTypes = ['historical', 'religious', 'tourism', 'nature', 'museum'] as const;
export const bodyRoles = ['overview', 'administration', 'geography', 'history', 'antiquities', 'heritage', 'religious', 'culture', 'economy', 'nature', 'tourism', 'services'] as const;

type StructureDocument = {
  id: number | string;
  locale?: unknown;
  section?: unknown;
  pageType?: unknown;
  isSectionHome?: unknown;
  parent?: unknown;
  related?: unknown;
};

function relatedIDs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new APIError('صيغة المقالات المرتبطة غير صالحة. / Invalid related articles format.', 400);
  if (value.length > MAX_RELATED_ARTICLES) throw new APIError(`الحد الأقصى ${MAX_RELATED_ARTICLES} مقالًا مرتبطًا. / At most ${MAX_RELATED_ARTICLES} related articles.`, 400);
  return value.map(item => canonicalRelationshipID(item) ?? '').filter(Boolean);
}

/** Parents and related pages stay in the same language; the hierarchy is acyclic and shallow. */
export const validateStructureRelations: CollectionBeforeValidateHook<StructureDocument> = async ({ data, originalDoc, req }) => {
  if (!data) return data;
  const locale = data.locale ?? originalDoc?.locale;
  const self = originalDoc?.id != null ? String(originalDoc.id) : undefined;
  const merged = { ...originalDoc, ...data };
  const parentID = canonicalRelationshipID(merged.parent);
  // Legacy callers (seed/import scripts) predate the page model. Infer the
  // type from the parent instead of rejecting them; an explicit choice is
  // always validated below.
  const explicitPageType = data.pageType !== undefined ? data.pageType : originalDoc?.pageType;
  const pageType = explicitPageType ?? (parentID !== null ? 'child' : 'main');
  if (!pageTypes.includes(pageType as (typeof pageTypes)[number])) {
    throw new APIError('نوع الصفحة غير صالح. / Invalid page type.', 400);
  }
  if (data.pageType === undefined && originalDoc?.pageType === undefined) data.pageType = pageType;
  if (pageType === 'child' && parentID === null) {
    throw new APIError('الصفحة الفرعية تحتاج صفحة رئيسية تتبع لها. / A child page must belong to a main page.', 400);
  }
  if (pageType === 'main' && parentID !== null) {
    throw new APIError('الصفحة الرئيسية لا تتبع صفحة أخرى؛ اجعلها صفحة فرعية أو أزل الصفحة الأم. / A main page cannot have a parent; make it a child page or clear the parent.', 400);
  }
  if (merged.isSectionHome === true) {
    if (pageType !== 'main') {
      throw new APIError('صفحة القسم الرئيسية يجب أن تكون صفحة رئيسية لا فرعية. / The section home must be a main page, not a child page.', 400);
    }
    const section = merged.section;
    if (typeof section !== 'string' || !section) throw new APIError('قسم الصفحة الرئيسية غير صالح. / Invalid section home.', 400);
    const where: Where = {
      and: [
        { section: { equals: section } },
        { locale: { equals: locale } },
        { isSectionHome: { equals: true } },
        ...(self ? [{ id: { not_equals: self } }] : []),
      ],
    };
    const existing = await req.payload.count({ collection: 'articles', overrideAccess: false, user: req.user, req, where });
    if (existing.totalDocs > 0) {
      throw new APIError('يوجد بالفعل صفحة رئيسية لهذا القسم بهذه اللغة. ألغِ تعيينها أولًا. / This section already has a home page in this language. Clear the existing one first.', 400);
    }
  }
  const read = (id: string) => req.payload.findByID({
    collection: 'articles', id, depth: 0, overrideAccess: false, user: req.user, req, select: { locale: true, parent: true },
  }) as Promise<{ locale?: unknown; parent?: unknown }>;

  if (data.parent !== undefined) {
    let current = canonicalRelationshipID(data.parent);
    const seen = new Set(self ? [self] : []);
    for (let depth = 0; current !== null; depth += 1) {
      if (seen.has(current)) throw new APIError('لا يمكن أن يتبع المقال نفسه أو أحد فروعه. / The hierarchy cannot contain a cycle.', 400);
      if (depth >= MAX_HIERARCHY_DEPTH) throw new APIError(`التسلسل أعمق من ${MAX_HIERARCHY_DEPTH} مستويات. / Hierarchy deeper than ${MAX_HIERARCHY_DEPTH} levels.`, 400);
      seen.add(current);
      const doc = await read(current);
      if (depth === 0 && doc.locale !== locale) throw new APIError('يجب أن يكون المقال الأب بلغة المقال نفسها. / The parent must be in the same language.', 400);
      current = canonicalRelationshipID(doc.parent);
    }
  }

  if (data.related !== undefined) {
    const ids = relatedIDs(data.related);
    if (self && ids.includes(self)) throw new APIError('لا يمكن ربط المقال بنفسه. / An article cannot be related to itself.', 400);
    if (new Set(ids).size !== ids.length) throw new APIError('المقالات المرتبطة مكررة. / Duplicate related articles.', 400);
    for (const id of ids) {
      if ((await read(id)).locale !== locale) throw new APIError('يجب أن تكون المقالات المرتبطة بلغة المقال نفسها. / Related articles must be in the same language.', 400);
    }
  }
  return data;
};
