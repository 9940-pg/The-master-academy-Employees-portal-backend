-- DropIndex
DROP INDEX "Batch_name_trgm_idx";

-- DropIndex
DROP INDEX "Course_title_trgm_idx";

-- DropIndex
DROP INDEX "Notice_title_trgm_idx";

-- DropIndex
DROP INDEX "StudyMaterial_title_trgm_idx";

-- DropIndex
DROP INDEX "Topic_title_trgm_idx";

-- DropIndex
DROP INDEX "User_email_trgm_idx";

-- DropIndex
DROP INDEX "User_name_trgm_idx";

-- AlterTable
ALTER TABLE "ScheduledClass" ADD COLUMN     "classLink" TEXT;
