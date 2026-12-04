import type { CollectionAfterChangeHook, CollectionAfterDeleteHook } from 'payload';
import { markPublicContentChanged } from '../lib/public-cache';

/**
 * Change markers for the public CMS cache. They run only for writes that reached the database
 * (inside the operation's transaction) and only record the change on the request; the REST route
 * and MCP tools invalidate after Payload has committed. Reads, denied or invalid writes never get here.
 */
type Doc = Record<string, unknown> | undefined;
const publishedArticle = (doc: Doc) => doc?._status === 'published';
const publicMedia = (doc: Doc) => doc?.published === true;

/** An article is visible only while published: drafts that were never public do not affect public pages. */
export const markArticleChange: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  if (publishedArticle(doc) || publishedArticle(previousDoc)) markPublicContentChanged(req);
  return doc;
};
export const markArticleDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  if (publishedArticle(doc)) markPublicContentChanged(req);
  return doc;
};

/** Media matters while approved for public delivery, including the edit that revokes approval. */
export const markMediaChange: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  if (publicMedia(doc) || publicMedia(previousDoc)) markPublicContentChanged(req);
  return doc;
};
export const markMediaDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  if (publicMedia(doc)) markPublicContentChanged(req);
  return doc;
};

/** Section and subsection names are public navigation data. */
export const markNavigationChange: CollectionAfterChangeHook = ({ doc, req }) => {
  markPublicContentChanged(req);
  return doc;
};
export const markNavigationDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  markPublicContentChanged(req);
  return doc;
};
