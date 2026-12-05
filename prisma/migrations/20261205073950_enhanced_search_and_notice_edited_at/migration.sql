-- AlterTable
ALTER TABLE "Notice" ADD COLUMN     "editedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Batch_name_idx" ON "Batch"("name");

-- CreateIndex
CREATE INDEX "Course_shortName_idx" ON "Course"("shortName");

-- CreateIndex
CREATE INDEX "Notice_title_idx" ON "Notice"("title");

-- CreateIndex
CREATE INDEX "Notice_createdAt_idx" ON "Notice"("createdAt");

-- CreateIndex
CREATE INDEX "StudentProfile_college_idx" ON "StudentProfile"("college");

-- CreateIndex
CREATE INDEX "StudentProfile_phone_idx" ON "StudentProfile"("phone");

-- CreateIndex
CREATE INDEX "StudyMaterial_title_idx" ON "StudyMaterial"("title");

-- CreateIndex
CREATE INDEX "Topic_title_idx" ON "Topic"("title");

-- CreateIndex
CREATE INDEX "User_name_idx" ON "User"("name");

-- CreateIndex
CREATE INDEX "User_designation_idx" ON "User"("designation");

-- Optional PostgreSQL pg_trgm GIN indexes for fast substring & typo-tolerant search
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS "User_name_trgm_idx" ON "User" USING gin ("name" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "User_email_trgm_idx" ON "User" USING gin ("email" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "Batch_name_trgm_idx" ON "Batch" USING gin ("name" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "Course_title_trgm_idx" ON "Course" USING gin ("title" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "Topic_title_trgm_idx" ON "Topic" USING gin ("title" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "Notice_title_trgm_idx" ON "Notice" USING gin ("title" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "StudyMaterial_title_trgm_idx" ON "StudyMaterial" USING gin ("title" gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
