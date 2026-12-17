import { Tag } from "./job.model";

export const UNTAGGED_QUESTIONS = "__untagged__";

export interface Question {
  id: string;
  question: string;
  answer?: string | null;
  createdBy: string;
  tags: Tag[];
  createdAt: Date;
  updatedAt: Date;
  createdVia?: string | null;
  folderId?: string | null;
  folderSortOrder?: number | null;
  folder?: { id: string; name: string } | null;
}
