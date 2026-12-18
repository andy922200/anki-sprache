/*
  Warnings:

  - You are about to drop the column `preferredLlmModel` on the `UserSettings` table. All the data in the column will be lost.
  - You are about to drop the column `preferredLlmProvider` on the `UserSettings` table. All the data in the column will be lost.
  - You are about to drop the `LlmApiKey` table. If the table is not empty, all the data it contains will be lost.

*/
BEGIN;

-- DropForeignKey
ALTER TABLE "LlmApiKey" DROP CONSTRAINT "LlmApiKey_userId_fkey";

-- AlterTable
ALTER TABLE "UserSettings" DROP COLUMN "preferredLlmModel",
DROP COLUMN "preferredLlmProvider";

-- DropTable
DROP TABLE "LlmApiKey";

COMMIT;
