import { PATROL_MATCH, type PatrolTermSets } from "./types";
import { cleanPatrolTerm, compactPatrolText, dedupePatrolTerms, termKeys } from "./text";

interface LocalDirection {
  id: string;
  triggers: readonly string[];
  strict: readonly string[];
  related: readonly string[];
  roots: readonly string[];
}

const LOCAL_DIRECTIONS: readonly LocalDirection[] = [
  {
    id: "ai-product",
    triggers: ["ai产品经理", "ai pm", "人工智能产品经理", "大模型产品经理", "aigc产品经理", "llm产品经理", "ai产品"],
    strict: ["AI 产品经理", "AI产品经理", "大模型产品经理", "人工智能产品经理", "AI PM", "AIGC 产品经理"],
    related: ["AI 产品", "策略产品经理", "策略产品", "产品经理", "AI 产品运营", "智能体产品", "大模型应用产品"],
    roots: ["AI", "产品", "PM", "大模型"],
  },
  {
    id: "product",
    triggers: ["产品经理", "产品", "product manager", "product owner", "pm"],
    strict: ["产品经理", "Product Manager", "PM", "Product Owner", "产品负责人"],
    related: ["产品运营", "策略产品经理", "用户产品经理", "增长产品经理", "商业产品经理", "平台产品经理", "项目经理"],
    roots: ["产品", "PM", "product"],
  },
  {
    id: "ai-algorithm",
    triggers: ["ai算法", "人工智能算法", "机器学习", "深度学习", "大模型算法", "llm", "算法工程师", "machine learning", "ml engineer", "ai engineer", "nlp算法", "cv算法", "推荐算法"],
    strict: ["算法工程师", "AI 算法工程师", "机器学习工程师", "深度学习工程师", "大模型算法工程师", "Machine Learning Engineer"],
    related: ["大模型应用工程师", "AI Infra 工程师", "NLP 算法工程师", "CV 算法工程师", "推荐算法工程师", "数据科学家", "MLOps 工程师"],
    roots: ["AI", "算法", "机器学习", "大模型", "ML"],
  },
  {
    id: "backend",
    triggers: ["后端", "后端工程师", "后端开发", "服务端", "服务器端", "backend", "back end", "server side", "java后端", "go后端", "python后端"],
    strict: ["后端工程师", "后端开发工程师", "服务端工程师", "服务器端开发工程师", "Backend Engineer", "Backend Developer"],
    related: ["Java 后端工程师", "Go 后端工程师", "Python 后端工程师", "全栈工程师", "平台工程师", "基础架构工程师", "DevOps 工程师"],
    roots: ["后端", "服务端", "backend", "server"],
  },
  {
    id: "frontend",
    triggers: ["前端", "前端工程师", "前端开发", "web前端", "frontend", "front end", "web developer", "react", "vue"],
    strict: ["前端工程师", "前端开发工程师", "Web 前端工程师", "Frontend Engineer", "Front-end Developer"],
    related: ["全栈工程师", "Web 开发工程师", "React 工程师", "Vue 工程师", "小程序工程师", "前端架构师"],
    roots: ["前端", "frontend", "web", "react", "vue"],
  },
  {
    id: "fullstack",
    triggers: ["全栈", "全栈工程师", "fullstack", "full stack", "full-stack"],
    strict: ["全栈工程师", "全栈开发工程师", "Full-stack Engineer", "Full Stack Developer"],
    related: ["后端工程师", "前端工程师", "Web 开发工程师", "平台工程师", "应用工程师"],
    roots: ["全栈", "fullstack", "full stack"],
  },
  {
    id: "business-analysis",
    triggers: ["商业分析", "商业分析师", "business analyst", "business analysis", "经营分析", "战略分析"],
    strict: ["商业分析师", "Business Analyst", "经营分析师", "战略分析师", "商业分析"],
    related: ["数据分析师", "经营分析", "战略分析", "商业运营", "咨询顾问", "产品经理"],
    roots: ["商业", "分析", "business"],
  },
  {
    id: "data-analysis",
    triggers: ["数据分析", "数据分析师", "data analyst", "data analysis", "数据科学", "data scientist", "bi分析", "bi工程师"],
    strict: ["数据分析师", "Data Analyst", "数据科学家", "Data Scientist", "BI 分析师"],
    related: ["商业分析师", "数据工程师", "数据产品经理", "经营分析师", "BI 工程师", "算法工程师"],
    roots: ["数据", "分析", "data", "BI"],
  },
  {
    id: "data-engineering",
    triggers: ["数据工程", "数据工程师", "数据开发", "data engineer", "etl", "数仓", "数据仓库"],
    strict: ["数据工程师", "数据开发工程师", "Data Engineer", "ETL 工程师", "数据仓库工程师"],
    related: ["大数据工程师", "数据平台工程师", "BI 工程师", "后端工程师", "数据分析师", "MLOps 工程师"],
    roots: ["数据", "数据工程", "data", "ETL", "数仓"],
  },
  {
    id: "operations",
    triggers: ["运营", "运营专员", "运营经理", "产品运营", "用户运营", "内容运营", "新媒体运营", "operations", "growth"],
    strict: ["运营专员", "运营经理", "Operations", "产品运营", "用户运营"],
    related: ["内容运营", "新媒体运营", "社群运营", "活动运营", "增长运营", "商业运营", "产品经理"],
    roots: ["运营", "产品运营", "operations", "增长"],
  },
  {
    id: "design",
    triggers: ["设计", "设计师", "ui设计", "ux设计", "ux", "ui", "交互设计", "视觉设计", "产品设计", "designer"],
    strict: ["UI 设计师", "UX 设计师", "用户体验设计师", "交互设计师", "视觉设计师", "产品设计师"],
    related: ["UI Designer", "UX Designer", "Product Designer", "平面设计", "设计运营", "产品经理"],
    roots: ["设计", "UI", "UX", "交互", "design"],
  },
  {
    id: "testing",
    triggers: ["测试", "测试工程师", "软件测试", "qa", "quality assurance", "测试开发", "自动化测试"],
    strict: ["测试工程师", "软件测试工程师", "QA 工程师", "自动化测试工程师", "测试开发工程师"],
    related: ["质量工程师", "测试经理", "后端工程师", "DevOps 工程师", "技术支持工程师"],
    roots: ["测试", "QA", "质量", "test"],
  },
  {
    id: "mobile",
    triggers: ["android", "安卓", "ios", "移动开发", "移动端", "flutter", "客户端"],
    strict: ["Android 工程师", "iOS 工程师", "移动开发工程师", "客户端工程师", "Flutter 工程师"],
    related: ["前端工程师", "全栈工程师", "跨端工程师", "小程序工程师", "测试工程师"],
    roots: ["Android", "iOS", "移动", "客户端", "Flutter"],
  },
  {
    id: "devops",
    triggers: ["devops", "sre", "运维", "基础设施", "平台工程", "cloud", "云原生"],
    strict: ["DevOps 工程师", "SRE 工程师", "运维工程师", "基础架构工程师", "云平台工程师"],
    related: ["后端工程师", "平台工程师", "云原生工程师", "MLOps 工程师", "系统工程师"],
    roots: ["DevOps", "SRE", "运维", "基础设施", "cloud"],
  },
];

const ROLE_SUFFIXES = ["工程师", "经理", "专员", "分析师", "设计师", "顾问", "实习生", "主管", "总监"] as const;
const GENERIC_ROOTS = new Set([
  "manager",
  "engineer",
  "specialist",
  "analyst",
  "designer",
  "intern",
  "经理",
  "工程师",
  "专员",
  "分析师",
  "设计师",
]);

function key(value: string): string {
  return compactPatrolText(value);
}

function directionFor(seed: string): LocalDirection | null {
  const seedKey = key(seed);
  if (!seedKey) return null;
  let best: { direction: LocalDirection; triggerLength: number } | null = null;
  for (const direction of LOCAL_DIRECTIONS) {
    for (const trigger of direction.triggers) {
      const triggerKey = key(trigger);
      if (!triggerKey) continue;
      if (!seedKey.includes(triggerKey)) continue;
      if (!best || triggerKey.length > best.triggerLength) {
        best = { direction, triggerLength: triggerKey.length };
      }
    }
  }
  return best?.direction ?? null;
}

function stripRoleSuffix(value: string): string {
  for (const suffix of ROLE_SUFFIXES) {
    if (value.endsWith(suffix) && value.length > suffix.length) {
      return value.slice(0, -suffix.length);
    }
  }
  return value;
}

export function patrolStemVariants(term: string): string[] {
  const cleaned = cleanPatrolTerm(term);
  if (!cleaned) return [];
  const pieces = cleaned
    .split(/[\s,，、/\\|+·：:;；_()（）\[\]-]+/)
    .map((piece) => piece.trim())
    .filter(Boolean);
  const stems: string[] = [];
  const add = (value: string) => {
    const candidate = value.trim();
    const candidateKey = key(candidate);
    if (!candidateKey || candidateKey.length < 2 || GENERIC_ROOTS.has(candidateKey)) return;
    stems.push(candidate);
  };

  add(stripRoleSuffix(cleaned));
  for (const piece of pieces) {
    add(stripRoleSuffix(piece));
    if (/^[a-z][a-z0-9+#.]*$/i.test(piece)) add(piece);
  }
  return dedupePatrolTerms(stems, 8);
}

export interface LocalPatrolExpansion extends PatrolTermSets {
  roots: string[];
}

/** Deterministic offline expansion: curated direction dictionary first, stem rules always added as review roots. */
export function expandPatrolKeywordsLocally(seedKeywords: readonly string[]): LocalPatrolExpansion {
  const seeds = dedupePatrolTerms(seedKeywords, PATROL_MATCH.STRICT_TERMS_LIMIT);
  const strict: string[] = [...seeds];
  const related: string[] = [];
  const roots: string[] = [];

  for (const seed of seeds) {
    const direction = directionFor(seed);
    if (direction) {
      strict.push(...direction.strict);
      related.push(...direction.related);
      roots.push(...direction.roots);
    }
    roots.push(...patrolStemVariants(seed));
  }

  const strictTerms = dedupePatrolTerms(strict, PATROL_MATCH.STRICT_TERMS_LIMIT);
  const strictKeys = termKeys(strictTerms);
  const relatedTerms = dedupePatrolTerms(related, PATROL_MATCH.RELATED_TERMS_LIMIT * 2)
    .filter((term) => !strictKeys.has(key(term)))
    .slice(0, PATROL_MATCH.RELATED_TERMS_LIMIT);
  return {
    strictTerms,
    relatedTerms,
    roots: dedupePatrolTerms(roots, 8),
  };
}

export function extractPatrolCoreRoots(seedKeywords: readonly string[]): string[] {
  return expandPatrolKeywordsLocally(seedKeywords).roots;
}
