import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Pages replace the article-only authoring model without changing public URLs.
 *
 * - `page_type`: `main` (top-level page in its section) or `child` (subpage).
 * - `is_section_home`: the one main page that becomes the section landing page.
 *
 * Existing rows are preserved. A page that already had a parent becomes a
 * child page; every other existing article becomes a main page. No section
 * home is selected automatically: editors choose it explicitly, so existing
 * section listings keep their current behaviour until then.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "kingdom_cms"."enum_articles_page_type" AS ENUM('main', 'child');
  CREATE TYPE "kingdom_cms"."enum__articles_v_version_page_type" AS ENUM('main', 'child');
  ALTER TABLE "kingdom_cms"."articles" ADD COLUMN "page_type" "kingdom_cms"."enum_articles_page_type" DEFAULT 'main' NOT NULL;
  ALTER TABLE "kingdom_cms"."articles" ADD COLUMN "is_section_home" boolean DEFAULT false;
  ALTER TABLE "kingdom_cms"."_articles_v" ADD COLUMN "version_page_type" "kingdom_cms"."enum__articles_v_version_page_type" DEFAULT 'main' NOT NULL;
  ALTER TABLE "kingdom_cms"."_articles_v" ADD COLUMN "version_is_section_home" boolean DEFAULT false;
  UPDATE "kingdom_cms"."articles" SET "page_type" = 'child' WHERE "parent_id" IS NOT NULL;
  UPDATE "kingdom_cms"."_articles_v" SET "version_page_type" = 'child' WHERE "version_parent_id" IS NOT NULL;
  CREATE INDEX "articles_page_type_idx" ON "kingdom_cms"."articles" USING btree ("page_type");
  CREATE INDEX "articles_is_section_home_idx" ON "kingdom_cms"."articles" USING btree ("is_section_home");
  CREATE INDEX "_articles_v_version_version_page_type_idx" ON "kingdom_cms"."_articles_v" USING btree ("version_page_type");
  CREATE INDEX "_articles_v_version_version_is_section_home_idx" ON "kingdom_cms"."_articles_v" USING btree ("version_is_section_home");`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   DROP INDEX "kingdom_cms"."articles_page_type_idx";
  DROP INDEX "kingdom_cms"."articles_is_section_home_idx";
  DROP INDEX "kingdom_cms"."_articles_v_version_version_page_type_idx";
  DROP INDEX "kingdom_cms"."_articles_v_version_version_is_section_home_idx";
  ALTER TABLE "kingdom_cms"."articles" DROP COLUMN "page_type";
  ALTER TABLE "kingdom_cms"."articles" DROP COLUMN "is_section_home";
  ALTER TABLE "kingdom_cms"."_articles_v" DROP COLUMN "version_page_type";
  ALTER TABLE "kingdom_cms"."_articles_v" DROP COLUMN "version_is_section_home";
  DROP TYPE "kingdom_cms"."enum_articles_page_type";
  DROP TYPE "kingdom_cms"."enum__articles_v_version_page_type";`)
}