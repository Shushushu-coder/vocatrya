export type VersionSummary = {
  id: string;
  versionNumber: number;
  status: string;
  currentVersion: boolean;
  label?: string | null;
  frozenAt?: string | Date | null;
  createdAt?: string | Date | null;
  submittedAttempts?: { id: string; companyLabel?: string | null; jobTitle?: string | null }[];
};

export type ExpressionRow = {
  hiddenAt?: string | Date | null;
  originRefId?: string | null;
  id: string;
  kind: string;
  content: string;
  sortOrder: number;
  evidenceStatus: string;
  evidenceLinks: { id: string; careerEvidenceId: string }[];
};

export type ItemRow = {
  hiddenAt?: string | Date | null;
  originRefId?: string | null;
  materialTitleSnapshot: string | null;
  itemMetaSnapshot?: string | null;
  id: string;
  itemKind: string;
  careerMaterialItemId: string | null;
  sortOrder: number;
  careerMaterialItem: {
    id: string;
    title: string;
    type: string;
    archivedAt: string | Date | null;
  } | null;
  expressions: ExpressionRow[];
};

export type SectionRow = {
  hiddenAt?: string | Date | null;
  originRefId?: string | null;
  id: string;
  title: string;
  systemKind: string | null;
  sortOrder: number;
  items: ItemRow[];
};

export type VersionGraph = {
  layoutConfig: string | null;
  id: string;
  versionNumber?: number;
  status: string;
  headerSnapshot: string | null;
  resumeVariant: { id: string; name: string; archivedAt: string | Date | null };
  submittedAttempts: { id: string }[];
  sections: SectionRow[];
};

export type MaterialOption = {
  id: string;
  title: string;
  type: string;
  summary?: string;
  evidence: { id: string; kind: string; content: string }[];
};
