import { PROFILE_LABEL_ALIASES } from "./data/labels.js";
import { getFamilyRelationFromText } from "./match.js";
import { normalizeMatchKey, normalizeText } from "./utils.js";
import { appState } from "../state.js";
import { formatQuickCopyValue } from "../ui/profilePanel.js";



  export function normalizeProfileCategory(title) {
    const text = normalizeText(title, 80);
    if (!text) {
      return "其他信息";
    }

    if (/基本|个人信息|联系方式/.test(text)) {
      return "基本信息";
    }
    if (/求职意向|意向岗位|期望薪资|期望工作|面试城市/.test(text)) {
      return "求职意向";
    }
    if (/教育|学历|学校/.test(text)) {
      return "教育经历";
    }
    if (/项目/.test(text)) {
      return "项目经历";
    }
    if (/实习|实践/.test(text)) {
      return "实习经历";
    }
    if (/工作经历/.test(text)) {
      return "工作经历";
    }
    if (/绩效考核|考核等级|考核排名/.test(text)) {
      return "绩效考核";
    }
    if (/专业技术资格|职业资格|职称/.test(text)) {
      return "专业资格";
    }
    if (/社团|校园活动/.test(text)) {
      return "社团工作";
    }
    if (/学生工作|班委|学生会|干部任职|在校职务/.test(text)) {
      return "学生工作";
    }
    if (/奖|惩|荣誉|成果/.test(text)) {
      return "奖惩情况";
    }
    if (/外语能力|外语|英语|四六级|CET|IELTS|TOEFL|GRE|GMAT/i.test(text)) {
      return "外语能力";
    }
    if (/计算机技能|IT技能|计算机能力/.test(text)) {
      return "计算机技能";
    }
    if (/证书|技能|计算机/.test(text)) {
      return "证书技能";
    }
    if (/语言|语种/i.test(text)) {
      return "语言能力";
    }
    if (/家庭|亲属|父亲|母亲|社会关系/.test(text)) {
      return "家庭信息";
    }
    if (/培训/.test(text)) {
      return "培训经历";
    }
    if (/论文|著作|刊物/.test(text)) {
      return "论文著作";
    }
    if (/专利/.test(text)) {
      return "专利成果";
    }
    if (/自我描述|自我评价|自我介绍/.test(text)) {
      return "自我描述";
    }
    if (/声明|疾病|不良|居留|任职|持股|调剂/.test(text)) {
      return "有关声明";
    }
    if (/自定义|补充/.test(text)) {
      return "自定义资料";
    }

    return text;
  }


  export function getCurrentProfileSections() {
    return profileV2ToProfileSections(appState.currentProfileV2);
  }


  export function getCurrentProfileEntries() {
    return buildProfileEntries(getCurrentProfileSections());
  }


  export function getEntryItemGroupKey(itemId) {
    const match = String(itemId || "").match(/^.*\.items\[\d+\]/);
    return match ? match[0] : "";
  }


  export function buildProfileEntries(sections) {
    const entries = [];
    const groupOrdersByCategory = new Map();
    for (const section of Array.isArray(sections) ? sections : []) {
      let groupOrders = groupOrdersByCategory.get(section.category);
      if (!groupOrders) {
        groupOrders = new Map();
        groupOrdersByCategory.set(section.category, groupOrders);
      }
      for (const item of section.items) {
        const itemIndex = entries.length;
        const itemGroupKey = getEntryItemGroupKey(item.itemId);
        let itemOccurrenceIndex = 0;
        if (itemGroupKey) {
          if (!groupOrders.has(itemGroupKey)) {
            groupOrders.set(itemGroupKey, groupOrders.size + 1);
          }
          itemOccurrenceIndex = groupOrders.get(itemGroupKey);
        }
        entries.push({
          ...item,
          itemId: item.itemId || `profileV2.unknown.items[${itemIndex}].value`,
          itemOccurrenceIndex,
          category: section.category,
          sectionKey: section.category,
          aliases: item.aliases || buildProfileItemAliases(section, item)
        });
      }
    }
    return entries;
  }


  export function hasCurrentProfileData() {
    return getCurrentProfileSections().length > 0;
  }


  export function profileV2ToProfileSections(profileV2) {
    if (!profileV2 || typeof profileV2 !== "object") {
      return [];
    }

    const sections = [];
    const sourceSections = profileV2.sections && typeof profileV2.sections === "object" ? profileV2.sections : {};
    for (const [sectionKey, section] of Object.entries(sourceSections)) {
      appendProfileV2Section(sections, sectionKey, section);
    }
    for (const [index, section] of (Array.isArray(profileV2.customSections) ? profileV2.customSections : []).entries()) {
      appendProfileV2Section(sections, section.key || `custom-${index}`, section);
    }

    return sections
      .map((section) => ({
        ...section,
        items: section.items.filter((item) => item.label)
      }))
      .filter((section) => section.items.length > 0);
  }


  export function appendProfileV2Section(sections, sectionKey, section) {
    if (!section || typeof section !== "object") {
      return;
    }

    const category = normalizeProfileCategory(section.title || sectionKey || "其他信息");
    const target = ensureProfileSection(sections, category, section.title || category);
    if (section.kind === "repeat") {
      const items = Array.isArray(section.items) ? section.items : [];
      items.forEach((item, itemIndex) => {
        const baseSubsection = normalizeText(item?.title || `${section.title || category} ${itemIndex + 1}`, 120);
        const familyRelation = category === "家庭信息" ? getFamilyRelationFromProfileItem(item, baseSubsection) : "";
        const subsection = buildProfileItemSubsection(baseSubsection, familyRelation);
        appendProfileV2Values(target, item?.values, {
          sectionKey,
          subsection,
          familyRelation,
          prefix: `profileV2.sections.${sectionKey}.items[${itemIndex}].values`
        });
        appendProfileV2CustomRows(target, item?.custom, {
          sectionKey,
          subsection,
          familyRelation,
          prefix: `profileV2.sections.${sectionKey}.items[${itemIndex}].custom`
        });
      });
      return;
    }

    appendProfileV2Values(target, section.values, {
      sectionKey,
      subsection: "",
      familyRelation: "",
      prefix: `profileV2.sections.${sectionKey}.values`
    });
    appendProfileV2CustomRows(target, section.custom, {
      sectionKey,
      subsection: "",
      familyRelation: "",
      prefix: `profileV2.sections.${sectionKey}.custom`
    });
  }


  export function getFamilyRelationFromProfileItem(item, fallbackText = "") {
    const titleRelation = getFamilyRelationFromText(fallbackText);
    if (titleRelation) {
      return titleRelation;
    }

    const values = item?.values && typeof item.values === "object" ? item.values : {};
    for (const [label, value] of Object.entries(values)) {
      if (/关系|与本人关系|亲属关系/.test(normalizeMatchKey(label))) {
        const relation = getFamilyRelationFromText(value);
        if (relation) {
          return relation;
        }
      }
    }
    return "";
  }


  export function buildProfileItemSubsection(baseSubsection, familyRelation) {
    const base = normalizeText(baseSubsection, 120);
    const relation = normalizeText(familyRelation, 40);
    if (!base) {
      return relation;
    }
    if (!relation || getFamilyRelationFromText(base) === relation) {
      return base;
    }
    return normalizeText(`${base} ${relation}`, 120);
  }


  export function ensureProfileSection(sections, category, sourceTitle) {
    let section = sections.find((item) => item.category === category);
    if (!section) {
      section = { category, sourceTitles: [], items: [] };
      sections.push(section);
    }
    if (sourceTitle && !section.sourceTitles.includes(sourceTitle)) {
      section.sourceTitles.push(sourceTitle);
    }
    return section;
  }


  export function getProfileSectionTitle(section) {
    if (!section) {
      return "";
    }

    const sourceTitle = Array.isArray(section.sourceTitles)
      ? section.sourceTitles.find((title) => Boolean(normalizeText(title, 120)))
      : "";
    return normalizeText(sourceTitle || section.category || "", 120);
  }


  export function appendProfileV2Values(section, values, context) {
    if (!values || typeof values !== "object") {
      return;
    }
    let index = 0;
    for (const [label, value] of Object.entries(values)) {
      appendProfileV2Entry(section, {
        label,
        value,
        subsection: context.subsection,
        familyRelation: context.familyRelation,
        itemId: `${context.prefix}[${index}]`
      });
      index += 1;
    }
  }


  export function appendProfileV2CustomRows(section, rows, context) {
    if (!Array.isArray(rows)) {
      return;
    }
    rows.forEach((row, index) => {
      appendProfileV2Entry(section, {
        label: row?.label || "",
        value: row?.value || "",
        subsection: context.subsection,
        familyRelation: context.familyRelation,
        itemId: `${context.prefix}[${index}].value`
      });
    });
  }


  export function appendProfileV2Entry(section, entry) {
    const label = normalizeText(entry.label || "", 120);
    const value = String(entry.value == null ? "" : entry.value).trim();
    if (!label || !value) {
      return;
    }

    const item = {
      label,
      value,
      preview: formatQuickCopyValue(value, 96),
      hasValue: true,
      subsection: normalizeText(entry.subsection || "", 120),
      familyRelation: normalizeText(entry.familyRelation || "", 40),
      itemId: entry.itemId || `profileV2.items[${section.items.length}].value`
    };
    item.aliases = buildProfileItemAliases(section, item);
    section.items.push(item);
  }


  export function buildProfileItemAliases(section, item) {
    const aliases = new Set();
    const label = normalizeText(item?.label || "", 120);
    const subsection = normalizeText(item?.subsection || "", 120);
    const category = normalizeText(section?.category || "", 120);
    const labelKey = normalizeMatchKey(label);

    if (label) {
      aliases.add(label);
      aliases.add(labelKey);
    }
    if (subsection) {
      aliases.add(subsection);
      aliases.add(normalizeMatchKey(subsection));
    }
    if (category) {
      aliases.add(category);
      aliases.add(normalizeMatchKey(category));
    }

    const aliasList = PROFILE_LABEL_ALIASES[label] || PROFILE_LABEL_ALIASES[labelKey] || [];
    for (const alias of aliasList) {
      aliases.add(alias);
      aliases.add(normalizeMatchKey(alias));
    }

    return Array.from(aliases).filter(Boolean);
  }


  export function buildProfileCatalogFromEntries(entries) {
    const sectionMap = new Map();
    const fields = [];

    for (const entry of entries) {
      if (!entry?.itemId || !entry?.label) {
        continue;
      }

      const field = {
        path: entry.itemId,
        label: [entry.category, entry.subsection, entry.label].filter(Boolean).join(" / "),
        aliases: Array.from(new Set([entry.label, entry.subsection, entry.category, ...(entry.aliases || [])].filter(Boolean)))
      };
      fields.push(field);

      const key = entry.category || "本地资料";
      if (!sectionMap.has(key)) {
        sectionMap.set(key, {
          key,
          title: key,
          fields: []
        });
      }
      sectionMap.get(key).fields.push(field);
    }

    return {
      sections: Array.from(sectionMap.values()),
      fields
    };
  }


  export function getProfileEntryByPath(entries, path) {
    if (!path) {
      return null;
    }
    return entries.find((entry) => entry.itemId === path) || null;
  }