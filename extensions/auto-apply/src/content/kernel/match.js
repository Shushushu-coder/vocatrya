import { CONTROL_SELECTOR, FIELD_ATTR, PANEL_ID } from "./constants.js";
import { ENGLISH_FIELD_LABELS, PROFILE_LABEL_ALIASES } from "./data/labels.js";
import { extractFieldContainerLabel, findFieldContainer, getAdapterLabelText, getFieldOptionLabelsText, getNearbyText, isGenericFieldLabel, isOptionOnlyLabel, normalizeFieldLabelText } from "./labels.js";
import { getScanFieldById } from "./plan.js";
import { getProfileEntryByPath } from "./profileModel.js";
import { findRepeatItemRoot } from "./repeatGroups.js";
import { getControlCurrentValue } from "./scan.js";
import { compactText, isVisible, normalizeMatchKey, normalizeText, textMatchScore } from "./utils.js";
import { normalizeChoiceLabel, normalizeDateValue } from "./writers/common.js";



  export function getFieldMatchLabel(field, fieldLabel) {
    const label = String(fieldLabel || field?.inferredLabel || field?.label || "");
    const translated = ENGLISH_FIELD_LABELS[normalizeMatchKey(label)];
    return translated || label;
  }


  export function inferFieldLabel(field) {
    const candidates = [];
    for (const value of [field?.label, field?.nearbyText, field?.placeholder, field?.name, field?.id, field?.title]) {
      const text = normalizeText(value, 280);
      if (text) {
        candidates.push(text);
      }
    }

    for (const candidate of candidates) {
      const parts = candidate.split(/\s*\|\s*/).map((part) => normalizeText(part, 120)).filter(Boolean);
      for (const part of parts) {
        const cleaned = part
          .replace(/^[*•\s]+/, "")
          .replace(/^[（(]?(必填|选填)[)）]?\s*/, "")
          .replace(/^(请输入|请选择|请填写|请写明|点击选择)\s*/, "")
          .replace(/[:：]\s*(请输入|请选择|上传文件)?$/, "")
          .replace(/\s*(请输入|请选择|点击选择|选择)$/g, "")
          .trim();
        if (
          cleaned &&
          cleaned.length <= 80 &&
          /[\u4e00-\u9fa5A-Za-z]/.test(cleaned) &&
          !/请输入|请选择|上传文件|内容列表|搜索分类或内容|OpenJobAutofill/.test(cleaned)
        ) {
          return cleaned.replace(/^[*•\s]+/, "");
        }
      }
    }

    return normalizeText(field?.label || field?.nearbyText || "", 80);
  }


  export function isFamilyRelationLabel(label) {
    const key = normalizeMatchKey(label);
    return /^(关系|与本人关系|亲属关系|家庭关系|社会关系)$/.test(key);
  }


  export function isFamilyMemberDetailLabel(label) {
    const key = normalizeMatchKey(label);
    return /^(姓名|出生日期|出生年月|生日|性别|政治面貌|学历|工作单位|单位名称|公司|职务|职位|岗位|联系电话|电话|手机号码|是否退休|退休情况|备注|联系地址|通讯地址|地址|住址)$/.test(key);
  }


  export function isFamilyMemberLabel(label) {
    return isFamilyRelationLabel(label) || isFamilyMemberDetailLabel(label);
  }


  export function getFamilyContextKey(field) {
    return compactText([
      field?.groupText,
      getFieldOptionLabelsText(field, 180),
      field?.section,
      field?.nearbyText,
      field?.label,
      field?.placeholder
    ].join(" "));
  }


  export function isLikelyFamilyMemberContext(field, label = "") {
    const key = getFamilyContextKey(field);
    const labelKey = normalizeMatchKey(label || field?.label || "");
    if (!key || /紧急联系人/.test(key)) {
      return false;
    }

    if (/是否存在亲属.*(应聘单位|本行|我行)|亲属在.*(应聘单位|本行|我行)|有关声明|电子签名/.test(key)) {
      return false;
    }

    if (/家庭情况|家庭信息|家庭及社会关系|社会关系|亲属信息|亲属情况|亲属关系|与本人关系|是否退休/.test(key)) {
      return true;
    }

    if (!isFamilyMemberLabel(labelKey)) {
      return false;
    }

    const indicators = [
      /关系|与本人关系|亲属关系/,
      /姓名/,
      /出生日期|出生年月/,
      /政治面貌/,
      /学历/,
      /工作单位|单位名称|公司/,
      /职务|职位|岗位/,
      /联系电话|手机号码|电话/,
      /是否退休|退休情况/
    ];
    const indicatorCount = indicators.reduce((count, pattern) => count + (pattern.test(key) ? 1 : 0), 0);
    return /关系|与本人关系|亲属关系/.test(key) && indicatorCount >= 4;
  }


  export function isFamilyScopedField(field, fieldLabel, fieldCategory) {
    return fieldCategory === "家庭信息" || isLikelyFamilyMemberContext(field, fieldLabel);
  }


  export function inferMatchSection(field) {
    const label = normalizeMatchKey(field?.inferredLabel || field?.label || "");
    if (isLikelyFamilyMemberContext(field, label)) {
      return "家庭信息";
    }

    const sectionOnlyText = String(field?.section || "");
    if (sectionOnlyText) {
      const repeatGroupSections = [
        ["教育经历", /教育经历|教育背景|education|academic/i],
        ["实习经历", /工作\/实习经历|工作实习经历|实习经历|实践经历|\bintern(ship)?\b/i],
        ["工作经历", /工作经历|work experience|employment|work history|professional experience/i],
        ["项目经历", /项目经历|项目经验|projects?\b/i],
        ["论文著作", /论文|著作|publication|paper/i],
        ["专利成果", /专利|patent/i],
        ["奖惩情况", /奖惩|获奖|奖励|荣誉|竞赛|award|honor/i],
        ["证书技能", /证书|资格证书|certificat/i],
        ["培训经历", /培训经历|training/i],
        ["绩效考核", /绩效考核|performance|appraisal/i],
        ["家庭信息", /家庭及社会关系|家庭情况|家庭信息|社会关系|family/i]
      ];
      let nearestCategory = "";
      let nearestIndex = Infinity;
      for (const [category, pattern] of repeatGroupSections) {
        const match = sectionOnlyText.match(pattern);
        if (match && match.index < nearestIndex) {
          nearestIndex = match.index;
          nearestCategory = category;
        }
      }
      if (nearestCategory) {
        return nearestCategory;
      }
    }

    const text = compactText([field?.groupText, getFieldOptionLabelsText(field, 180), field?.section, field?.nearbyText, field?.label].join(" "));
    if (!text) {
      return "";
    }

    if (/自我评价|自我描述|自我介绍|相关情况说明/.test(text)) {
      return "自我描述";
    }
    if (/近三年年度绩效考核|绩效考核|考核年度|考核等级/.test(text)) {
      return "绩效考核";
    }
    if (/证明人|联系方式|备注/.test(label) && /排名|考核|绩效|证明人/.test(text) && !/实习|实践|项目/.test(text)) {
      return "绩效考核";
    }
    if (/专业技术资格|职业资格|职称/.test(text)) {
      return "专业资格";
    }
    if (/有关声明|声明|永居权|永久居留|背景调查|事实完全相符|非法组织|重大疾病|传染病|行政处罚|失信被执行人|境外居留|第三方企业|任兼职|持有企业股权|用人单位辞退/.test(text)) {
      return "有关声明";
    }
    if (/家庭情况|家庭信息|家庭及社会关系|社会关系|亲属信息|亲属情况|亲属关系|与本人关系|是否退休/.test(text)) {
      return "家庭信息";
    }
    if (/求职意向|意向岗位|预计入职|期望工作城市|期望薪资|当前薪资|当前年收入|面试城市|意向城市|目标岗位|简历来源|目前工作地/.test(text)) {
      return "求职意向";
    }
    if (
      /个人信息|基本信息/.test(text) ||
      /^(姓名|性别|出生日期|民族|政治面貌|籍贯|户口所在地|现户口所在地|当前居住地|当前居住地详细地址|净身高cm|身高|体重kg|体重|血型|婚姻状况|电子邮箱|手机号码|电话)$/.test(label)
    ) {
      return "基本信息";
    }
    if (/证书信息|证书类别|证书名称|发证单位|证书编号/.test(text)) {
      return "证书技能";
    }
    if (/教育经历|学历|学校名称|学院名称|专业名称|培养方式|升学类型|education|academic|university|college|gpa|major|degree/.test(text)) {
      return "教育经历";
    }
    if (/工作经历|有无工作经历|现工作单位|当前工作单位|工作职责|workexperience|employment|workhistory|professionalexperience|employer|jobtitle/.test(text)) {
      return "工作经历";
    }
    if (/工作实习经历|工作\/实习经历|实习经历|实践|单位名称|职位名称|internship/.test(text)) {
      return "实习经历";
    }
    if (/在校职务|社团|学生工作|部门名称/.test(text)) {
      return /学生工作/.test(text) ? "学生工作" : "社团工作";
    }
    if (/奖惩信息|奖惩情况|奖惩名称|奖惩时间|奖励|荣誉|获奖|学术成果/.test(text)) {
      return "奖惩情况";
    }
    if (/技能|资格证书|证书|计算机水平|其它技能|语言能力|语言类型|四六级|六级|四级|TOEFL|IELTS|GRE|GMAT/i.test(text)) {
      if (/语言|外语|四六级|六级|四级|TOEFL|IELTS|GRE|GMAT/i.test(text)) {
        return "外语能力";
      }
      if (/计算机|IT技能|计算机水平|其它技能/.test(text)) {
        return "计算机技能";
      }
      return "证书技能";
    }
    if (/培训经历|培训名称|培训机构|培训课程/.test(text)) {
      return "培训经历";
    }
    if (/论文|著作|刊物名称|论文名称/.test(text)) {
      return "论文著作";
    }
    if (/专利|专利名称|专利编号/.test(text)) {
      return "专利成果";
    }
    if (/受到奖励|学术成果|社会校园活动|社会\/校园活动|校园活动|兴趣爱好|特长|爱好及专长/.test(text)) {
      return "其他信息";
    }
    if (/是否|有无|能否|同意|接受|服从/.test(text) && /亲属|调剂|背景|居留|疾病|处罚|任职|持股|股票/.test(text)) {
      return "有关声明";
    }
    if (/其他信息|其他个人情况|附加信息|附加问题/.test(text)) {
      return "其他信息";
    }
    return "";
  }


  export function getEntryCategoryBonus(fieldCategory, entryCategory) {
    if (!fieldCategory || !entryCategory) {
      return 0;
    }

    if (fieldCategory === entryCategory) {
      return 14;
    }

    const compatiblePairs = new Map([
      ["基本信息", ["其他信息", "教育经历"]],
      ["教育经历", ["基本信息"]],
      ["实习经历", ["项目经历"]],
      ["项目经历", ["实习经历"]],
      ["工作经历", ["实习经历"]],
      ["绩效考核", ["工作经历"]],
      ["社团工作", ["学生工作"]],
      ["学生工作", ["社团工作"]],
      ["专业资格", ["证书技能"]],
      ["外语能力", ["语言能力", "证书技能"]],
      ["语言能力", ["外语能力", "证书技能"]],
      ["计算机技能", ["证书技能", "其他信息"]],
      ["证书技能", ["外语能力", "计算机技能", "其他信息", "专业资格"]],
      ["自我描述", ["其他信息"]],
      ["有关声明", ["其他信息"]]
    ]);

    const compatible = compatiblePairs.get(fieldCategory) || [];
    return compatible.includes(entryCategory) ? 6 : -8;
  }


  export function isExplanatoryField(text) {
    const key = normalizeMatchKey(text);
    if (/自我评价|自我描述|自我介绍|相关情况说明/.test(key)) {
      return false;
    }
    return /原因|说明|理由|备注/.test(key);
  }


  export function isExplanatoryEntry(text) {
    return /原因|说明|理由|备注/.test(normalizeMatchKey(text));
  }


  export function isCategoryCompatibleForMapping(fieldCategory, entryCategory) {
    if (!fieldCategory || !entryCategory) {
      return true;
    }

    if (fieldCategory === entryCategory) {
      return true;
    }

    const compatiblePairs = new Map([
      ["基本信息", ["其他信息", "教育经历"]],
      ["实习经历", ["项目经历", "工作经历"]],
      ["工作经历", ["实习经历"]],
      ["绩效考核", ["工作经历"]],
      ["项目经历", ["实习经历"]],
      ["社团工作", ["学生工作"]],
      ["学生工作", ["社团工作"]],
      ["专业资格", ["证书技能"]],
      ["外语能力", ["语言能力", "证书技能"]],
      ["语言能力", ["外语能力", "证书技能"]],
      ["计算机技能", ["证书技能", "其他信息"]],
      ["证书技能", ["外语能力", "语言能力", "计算机技能", "专业资格"]],
      ["有关声明", ["其他信息"]],
      ["自我描述", ["其他信息"]],
      ["其他信息", ["有关声明", "奖惩情况", "社团工作", "学生工作", "自我描述"]]
    ]);

    return (compatiblePairs.get(fieldCategory) || []).includes(entryCategory);
  }


  export function isNameLikeLabel(labelKey) {
    return /姓名|联系人|证明人|推荐人|介绍人/.test(labelKey);
  }


  export function isPhoneLikeLabel(labelKey) {
    return /电话|手机|联系方式|联系电话|手机号/.test(labelKey);
  }


  export function isRoleLikeLabel(labelKey) {
    return /职务|职位|岗位|角色/.test(labelKey);
  }


  export function isRelationLikeLabel(labelKey) {
    return /关系|与本人关系|亲属关系/.test(labelKey);
  }


  export function hasRelationLikeOptions(optionText) {
    return /父亲|母亲|爸爸|妈妈|配偶|爱人|丈夫|妻子|兄弟|姐妹|哥哥|姐姐|弟弟|妹妹|儿子|女儿|朋友|同学|同事|亲属|关系/.test(optionText);
  }


  export function getContextualAddressBucket(key, labelKey) {
    const provinceLike = /省|省份/.test(labelKey);
    const cityLike = /市|城市|地区/.test(labelKey);
    const addressLike = /地址|住址|详细地址|街道|门牌|通讯|通信|邮寄|收件/.test(labelKey);

    if (/籍贯/.test(key)) {
      if (provinceLike || /籍贯省/.test(key)) {
        return "nativeProvince";
      }
      if (cityLike || /籍贯市/.test(key)) {
        return "nativeCity";
      }
      return "nativePlace";
    }

    if (/生源地|生源户口|生源所在地/.test(key)) {
      if (provinceLike || /生源地省/.test(key)) {
        return "sourceProvince";
      }
      if (cityLike || /生源地市/.test(key)) {
        return "sourceCity";
      }
      return "sourcePlace";
    }

    if (/户口|户籍/.test(key)) {
      if (provinceLike || /户口所在地省|户籍所在地省/.test(key)) {
        return "hukouProvince";
      }
      if (cityLike || /户口所在地市|户籍所在地市/.test(key)) {
        return "hukouCity";
      }
      return "hukouPlace";
    }

    if (/通讯地址|通信地址|联系地址|邮寄地址|收件地址/.test(key)) {
      return "mailingAddress";
    }

    if (/当前居住|现居住|现居地|居住城市|居住地|现住址/.test(key)) {
      if (addressLike || /详细地址|地址|住址|街道|门牌/.test(key)) {
        return "currentResidenceAddress";
      }
      return "currentResidenceCity";
    }

    return "";
  }


  export function getContextualSemanticBucket(field, fieldLabel, fieldCategory) {
    const labelKey = normalizeMatchKey(fieldLabel || field?.label || "");
    const optionText = getFieldOptionLabelsText(field, 200);
    // 上下文门控只看块级结构信号（类别 + 同块字段标签），
    // 不再把区块噪声、邻近文本和字段自身混入 key，
    // 避免单个字段被无关上下文劫持到错误语义桶。
    const scopeKey = compactText([fieldCategory, field?.groupText].join(" "));
    const contextKey = compactText([fieldCategory, field?.groupText, field?.section].join(" "));

    if (!scopeKey && !contextKey) {
      return "";
    }

    if (
      /家庭信息|家庭情况|家庭及社会关系|社会关系|亲属信息|亲属情况|亲属关系|与本人关系/.test(scopeKey) &&
      !/是否存在亲属.*(应聘单位|本行|我行)|亲属在.*(应聘单位|本行|我行)|有关声明|电子签名/.test(scopeKey)
    ) {
      if (isRelationLikeLabel(labelKey) || hasRelationLikeOptions(optionText)) {
        return "familyRelation";
      }
      if (/姓名/.test(labelKey)) {
        return "familyName";
      }
      if (/出生日期|出生年月|生日/.test(labelKey)) {
        return "familyBirthDate";
      }
      if (/政治面貌/.test(labelKey)) {
        return "familyPoliticalStatus";
      }
      if (/学历/.test(labelKey)) {
        return "familyEducationLevel";
      }
      if (/工作单位|单位名称|公司/.test(labelKey)) {
        return "familyEmployer";
      }
      if (isRoleLikeLabel(labelKey)) {
        return "familyRole";
      }
      if (isPhoneLikeLabel(labelKey)) {
        return "familyPhone";
      }
      if (/联系地址|通讯地址|地址|住址/.test(labelKey)) {
        return "familyAddress";
      }
      if (/是否退休|退休情况/.test(labelKey)) {
        return "familyRetired";
      }
    }

    if (/绩效考核|考核年度|考核等级/.test(scopeKey)) {
      if (isPhoneLikeLabel(labelKey)) {
        return "performanceContact";
      }
      if (isNameLikeLabel(labelKey)) {
        return "performanceReference";
      }
      if (/排名/.test(labelKey) || /排名/.test(scopeKey)) {
        return "performanceRank";
      }
      if (/绩效考核等级|考核等级/.test(labelKey) || /绩效考核等级|考核等级/.test(scopeKey)) {
        return "performanceLevel";
      }
      if (/说明|评语|备注/.test(labelKey) || /说明|评语|备注/.test(scopeKey)) {
        return "performanceNote";
      }
    }

    if (/紧急联系人|紧急联系方式/.test(scopeKey)) {
      if (isRelationLikeLabel(labelKey) || hasRelationLikeOptions(optionText)) {
        return "emergencyRelation";
      }
      if (isPhoneLikeLabel(labelKey)) {
        return "emergencyPhone";
      }
      if (isNameLikeLabel(labelKey) || /紧急联系人/.test(labelKey)) {
        return "emergencyContact";
      }
    }

    if (/证明人|推荐人|介绍人/.test(scopeKey) && !/紧急联系人/.test(scopeKey)) {
      if (isPhoneLikeLabel(labelKey)) {
        return "referencePhone";
      }
      if (isRoleLikeLabel(labelKey)) {
        return "referenceRole";
      }
      if (isNameLikeLabel(labelKey)) {
        return "referenceName";
      }
    }

    // 日期标签按所在块类别分桶，避免专利/证书/奖项/论文日期互相误配。
    if (/时间|日期|年月|期限|截止/.test(labelKey)) {
      if (/专利/.test(scopeKey)) {
        return "patentDate";
      }
      if (/证书|资格|执照/.test(scopeKey)) {
        return "certificateDate";
      }
      if (/奖惩|获奖|奖励|荣誉|奖项|竞赛/.test(scopeKey)) {
        return "awardDate";
      }
      if (/论文|著作|刊物|发表/.test(scopeKey)) {
        return "paperDate";
      }
    }

    return getContextualAddressBucket(contextKey, labelKey);
  }


  export function getSemanticBucket(text, category = "") {
    const key = normalizeMatchKey([category, text].join(" "));
    if (!key) {
      return "";
    }

    if (/是否存在亲属.*(应聘单位|本行|我行)|亲属在.*(应聘单位|本行|我行)/.test(key)) {
      return "declarationRelativeAtEmployer";
    }

    if (/家庭信息|家庭情况|家庭及社会关系|社会关系|亲属信息|亲属情况|亲属关系/.test(key)) {
      if (/与本人关系|亲属关系|^家庭信息关系$|关系/.test(key)) {
        return "familyRelation";
      }
      if (/姓名/.test(key)) {
        return "familyName";
      }
      if (/出生日期|出生年月|生日/.test(key)) {
        return "familyBirthDate";
      }
      if (/政治面貌/.test(key)) {
        return "familyPoliticalStatus";
      }
      if (/学历/.test(key)) {
        return "familyEducationLevel";
      }
      if (/工作单位|单位名称|公司/.test(key)) {
        return "familyEmployer";
      }
      if (/职务|职位|岗位/.test(key)) {
        return "familyRole";
      }
      if (/联系电话|手机号码|电话/.test(key)) {
        return "familyPhone";
      }
      if (/联系地址|通讯地址|地址|住址/.test(key)) {
        return "familyAddress";
      }
      if (/是否退休|退休情况/.test(key)) {
        return "familyRetired";
      }
      if (/备注/.test(key)) {
        return "familyNote";
      }
    }

    if (/是否患有|传染病|高血压|心脏病|糖尿病|肾炎|精神病|影响工作的疾病|重大疾病/.test(key)) {
      return "declarationDisease";
    }
    if (/第三方企业|任兼职|持有企业股权|私募股权/.test(key)) {
      return "declarationThirdPartyEquity";
    }
    if (/不良行为记录|犯罪记录|行政处罚|党纪处分|违纪违规|失信被执行人/.test(key)) {
      return "declarationBadRecord";
    }
    if (/用人单位辞退|曾被辞退|辞退情况/.test(key)) {
      return "declarationDismissed";
    }
    if (/金融机构营销|业务风险/.test(key)) {
      return "declarationFinancialMarketingRisk";
    }
    if (/境外.*(长期|永久)居留权|永久居留权|永居权/.test(key)) {
      return "declarationOverseasResidence";
    }
    if (/教育经历.*最高学历/.test(key)) {
      return "isHighestEducation";
    }
    if (/最高全日制学历/.test(key)) {
      return "highestFullTimeEducation";
    }
    if (/最高学历/.test(key)) {
      return "highestEducationLevel";
    }
    if (/是否海外学历|是否海外教育经历|是否为海外教育经历/.test(key)) {
      return "overseasEducation";
    }
    if (/毕（结、肆）业|毕结肆业|毕业状态|毕业结业肄业在读/.test(key)) {
      return "graduationStatus";
    }
    if (/学历证书号/.test(key)) {
      return "educationCertificate";
    }
    if (/^学历$|学历层次|教育经历学历/.test(key)) {
      return "educationLevel";
    }
    if (/^学位$|学位类型|教育经历学位/.test(key)) {
      return "degree";
    }
    if (/绩效考核|考核年度|考核等级/.test(key)) {
      if (/联系方式|联系电话|电话/.test(key)) {
        return "performanceContact";
      }
      if (/证明人|推荐人/.test(key)) {
        return "performanceReference";
      }
      if (/排名/.test(key)) {
        return "performanceRank";
      }
      if (/绩效考核等级|考核等级/.test(key)) {
        return "performanceLevel";
      }
      if (/说明|评语|备注/.test(key)) {
        return "performanceNote";
      }
    }
    if (/专业技术资格|职业资格|职称/.test(key)) {
      if (/有无|是否/.test(key)) {
        return "professionalQualificationAvailable";
      }
      if (/职业资格证书|资格证书/.test(key)) {
        return "professionalCertificate";
      }
      return "professionalQualification";
    }
    if (/学校所在国家|学校国家/.test(key)) {
      return "schoolCountry";
    }
    if (/姓拼音|姓氏拼音/.test(key)) {
      return "lastNamePinyin";
    }
    if (/名拼音|名字拼音/.test(key)) {
      return "firstNamePinyin";
    }
    if (/英文名|英文姓名|english\s*name/i.test(key)) {
      return "englishName";
    }
    if (/导师|指导教师|supervisor|advisor/i.test(key)) {
      return "advisor";
    }
    if (/实验室|lab(oratory)?\b/i.test(key)) {
      return "lab";
    }
    if (/研究方向|研究领域|研究课题|课题方向/.test(key)) {
      return "researchDirection";
    }
    if (/^姓名$|真实姓名/.test(key)) {
      return "fullName";
    }
    if (/^姓$|中文姓|姓氏/.test(key)) {
      return "lastName";
    }
    if (/^名$|中文名|名字/.test(key)) {
      return "firstName";
    }
    if (/国籍|国家或地区/.test(key) && !/学校/.test(key)) {
      return "nationality";
    }
    if (/证件类型|身份证件类型/.test(key)) {
      return "idType";
    }
    if (/证件号码|身份证号|身份证号码/.test(key)) {
      return "idNumber";
    }
    if (/民族/.test(key)) {
      return "ethnicity";
    }
    if (/政治面貌|政治身份/.test(key)) {
      return "politicalStatus";
    }
    if (/婚姻状况|婚姻状态/.test(key)) {
      return "maritalStatus";
    }
    if (/血型|血液类型/.test(key)) {
      return "bloodType";
    }
    if (/净身高|身高/.test(key)) {
      return "height";
    }
    if (/体重/.test(key)) {
      return "weight";
    }
    if (/确认邮箱|再次输入邮箱/.test(key)) {
      return "confirmEmail";
    }
    if (/电子邮箱|邮箱|email|mail/.test(key)) {
      return "email";
    }
    if (/qq/.test(key)) {
      return "qq";
    }
    if (/紧急联系人手机|紧急联系人电话/.test(key)) {
      return "emergencyPhone";
    }
    if (/与紧急联系人关系|紧急联系人关系/.test(key)) {
      return "emergencyRelation";
    }
    if (/紧急联系人/.test(key)) {
      return "emergencyContact";
    }
    if (/证明人联系方式|证明人电话|证明人手机号/.test(key)) {
      return "referencePhone";
    }
    if (/证明人职位|证明人职务/.test(key)) {
      return "referenceRole";
    }
    if (/证明人姓名|证明人|推荐人/.test(key)) {
      return "referenceName";
    }
    if (/手机号码|手机号|手机|联系电话|电话号码/.test(key)) {
      return "phone";
    }
    if (/微信|wechat/.test(key)) {
      return "wechat";
    }
    if (/预计入职时间|可入职时间|到岗时间/.test(key)) {
      return "availableDate";
    }
    if (/简历名称|简历标题/.test(key)) {
      return "resumeTitle";
    }
    if (/有无工作经历|是否有工作经历/.test(key)) {
      return "workExperienceAvailable";
    }
    if (/离职原因|离开原因/.test(key)) {
      return "leavingReason";
    }
    if (/意向岗位|目标岗位|应聘岗位|申请岗位/.test(key)) {
      return "targetPosition";
    }
    if (/当前薪资|目前薪资|现薪资/.test(key)) {
      return "currentSalary";
    }
    if (/当前年收入|目前年收入|现年收入/.test(key)) {
      return "currentAnnualIncome";
    }
    if (/期望薪资|期望年薪|期望月薪|期望年收入/.test(key)) {
      return "expectedSalary";
    }
    if (/期望工作城市|意向工作城市|期望城市|意向城市/.test(key)) {
      return "expectedCity";
    }
    if (/面试城市|可面试城市/.test(key)) {
      return "interviewCity";
    }
    if (/当前居住地详细地址|现居住详细地址|现居住地址|居住地址|现住址|当前地址/.test(key)) {
      return "currentResidenceAddress";
    }
    if (/当前居住地|现居住地|现居住城市|居住城市|现居地/.test(key)) {
      return "currentResidenceCity";
    }
    if (/通讯地址|通信地址|联系地址|邮寄地址|收件地址/.test(key)) {
      return "mailingAddress";
    }
    if (/出生日期|出生年月|生日/.test(key)) {
      return "birthDate";
    }
    if (/开始时间|入学时间|开始日期/.test(key)) {
      return "startDate";
    }
    if (/结束时间|毕业时间|取得毕业证时间|截止时间/.test(key)) {
      return "endDate";
    }
    if (/培养方式|学习形式|教育类型/.test(key)) {
      return "trainingMode";
    }
    if (/学制|学习年限/.test(key)) {
      return "studyLength";
    }
    if (/学号|学生证号/.test(key)) {
      return "studentId";
    }
    if (/学校所在城市|学校城市|学校所在地|院校所在地|学校所在地区/.test(key)) {
      return "schoolCity";
    }
    if (/学校名称|毕业院校|院校名称|所在学校|就读学校|^学校$|学校$/.test(key)) {
      return "school";
    }
    if (/院系|学院名称/.test(key)) {
      return "department";
    }
    if (/专业类型|专业名称|所学专业|专业$/.test(key)) {
      return "major";
    }
    if (/现工作单位|当前工作单位/.test(key)) {
      return "currentEmployer";
    }
    if (/工作单位|单位名称|公司名称|^公司$|实习单位/.test(key)) {
      return "employer";
    }
    if (/部门/.test(key)) {
      return "department";
    }
    if (/工作内容描述|工作内容|工作描述|职位描述|岗位描述|实践内容|职责描述/.test(key)) {
      return "description";
    }
    if (/职务|岗位|职位/.test(key)) {
      return "role";
    }
    if (/籍贯省/.test(key)) {
      return "nativeProvince";
    }
    if (/籍贯市/.test(key)) {
      return "nativeCity";
    }
    if (/^籍贯$|籍贯所在地/.test(key)) {
      return "nativePlace";
    }
    if (/生源地省/.test(key)) {
      return "sourceProvince";
    }
    if (/生源地市/.test(key)) {
      return "sourceCity";
    }
    if (/^生源地$|生源所在地|生源户口/.test(key)) {
      return "sourcePlace";
    }
    if (/现户口所在地省|户口所在地省|户籍所在地省/.test(key)) {
      return "hukouProvince";
    }
    if (/现户口所在地市|户口所在地市|户籍所在地市/.test(key)) {
      return "hukouCity";
    }
    if (/现户口所在地|户口所在地|户籍所在地/.test(key)) {
      return "hukouPlace";
    }
    if (/工作实习地点省|工作地点省|实习地点省/.test(key)) {
      return "workProvince";
    }
    if (/工作实习地点市|工作地点市|实习地点市/.test(key)) {
      return "workCity";
    }
    if (/工作实习地点|工作地点|实习地点/.test(key)) {
      return "workPlace";
    }
    if (/高考所在地省/.test(key)) {
      return "examProvince";
    }
    if (/高考所在地市/.test(key)) {
      return "examCity";
    }
    if (/高考所在地|高考省份/.test(key)) {
      return "examPlace";
    }
    if (/平均学分成绩gpa|有无gpa|是否有gpa/.test(key) && !/分数|满分|评价体系/.test(key)) {
      return "gpaAvailable";
    }
    if (/gpa分数|绩点分数|平均学分成绩.*分数|请输入gpa分数数字/.test(key)) {
      return "gpaScore";
    }
    if (/gpa满分|绩点满分|4分制|5分制|评价体系/.test(key)) {
      return "gpaScale";
    }
    if (/班级排名|专业排名/.test(key) && /原因/.test(key)) {
      return "rankReason";
    }
    if (/班级排名/.test(key)) {
      return "classRank";
    }
    if (/专业排名/.test(key)) {
      return "majorRank";
    }
    if (/高考总分|总分数/.test(key)) {
      return "examTotal";
    }
    if (/高考科目|文理科/.test(key)) {
      return "examSubject";
    }
    if (/高考时间/.test(key)) {
      return "examDate";
    }
    if (/六级获得时间|六级获取日期|六级取得时间/.test(key)) {
      return "cet6Date";
    }
    if (/六级有效期/.test(key)) {
      return "cet6ValidUntil";
    }
    if (/六级分数/.test(key)) {
      return "cet6Score";
    }
    if (/^六级$|大学英语六级|cet6/.test(key)) {
      return "cet6Taken";
    }
    if (/四级获得时间|四级获取日期|四级取得时间/.test(key)) {
      return "cet4Date";
    }
    if (/四级有效期/.test(key)) {
      return "cet4ValidUntil";
    }
    if (/四级分数/.test(key)) {
      return "cet4Score";
    }
    if (/^四级$|大学英语四级|cet4/.test(key)) {
      return "cet4Taken";
    }
    if (/toefl.*分数|托福.*分数/.test(key)) {
      return "toeflScore";
    }
    if (/ielts.*分数|雅思.*分数/.test(key)) {
      return "ieltsScore";
    }
    if (/gre.*分数/.test(key)) {
      return "greScore";
    }
    if (/gmat.*分数/.test(key)) {
      return "gmatScore";
    }
    if (/^toefl$|托福/.test(key)) {
      return "toeflTaken";
    }
    if (/^ielts$|雅思/.test(key)) {
      return "ieltsTaken";
    }
    if (/^gre$/.test(key)) {
      return "greTaken";
    }
    if (/^gmat$/.test(key)) {
      return "gmatTaken";
    }
    if (/外语种类|外语语种|语言类型|语种/.test(key)) {
      return "languageType";
    }
    if (/证书名称技能名称|证书名称|技能名称/.test(key) && /外语|语言|英语|六级|四级|cet|toefl|ielts|gre|gmat/i.test(key)) {
      return "languageCertificate";
    }
    if (/掌握程度|熟练程度|语言水平|外语水平/.test(key)) {
      return "proficiency";
    }
    if (/听说能力|听说/.test(key)) {
      return "listeningSpeaking";
    }
    if (/读写能力|读写/.test(key)) {
      return "readingWriting";
    }
    if (/证书类别|证书类型|资格证书类别/.test(key)) {
      return "certificateCategory";
    }
    if (/证书编号|证书号码/.test(key)) {
      return "certificateNumber";
    }
    if (/证书获得时间|证书取得时间|获得时间|获取日期|取得时间/.test(key) && /证书|技能|外语|语言|英语|六级|四级|cet|toefl|ielts|gre|gmat/i.test(key)) {
      return "certificateDate";
    }
    if (/授予单位|颁发单位|发证机构|证书颁发单位/.test(key)) {
      return "certificateIssuer";
    }
    if (/证书说明|证书描述|证书备注/.test(key)) {
      return "certificateNote";
    }
    if (/考试分数|高考分数|分数/.test(key)) {
      return "examScore";
    }
    if (/项目名称|实践名称/.test(key)) {
      return "projectName";
    }
    if (/参与人数|团队人数|项目人数/.test(key)) {
      return "projectPeople";
    }
    if (/项目内容|项目描述/.test(key)) {
      return "projectDescription";
    }
    if (/本人职责|个人职责|职责/.test(key)) {
      return "responsibility";
    }
    if (/项目成果|实践成果|工作成果|实习成果/.test(key)) {
      return "result";
    }
    if (/项目链接|项目地址|作品链接/.test(key)) {
      return "projectUrl";
    }
    if (/奖惩解除时间|处分解除时间|解除时间/.test(key)) {
      return "awardReleaseDate";
    }
    if (/奖惩时间|获奖时间|奖励时间/.test(key)) {
      return "awardDate";
    }
    if (/奖惩名称|奖励名称|奖项名称|荣誉名称/.test(key)) {
      return "awardName";
    }
    if (/颁奖单位|授奖单位|奖惩单位/.test(key)) {
      return "awardIssuer";
    }
    if (/奖励等级|奖项等级|奖励级别|奖惩层级/.test(key)) {
      return "awardLevel";
    }
    if (/奖惩描述|获奖描述|奖励描述|奖惩原因/.test(key)) {
      return "awardDescription";
    }
    if (/培训名称|培训项目/.test(key)) {
      return "trainingName";
    }
    if (/培训机构|培训单位/.test(key)) {
      return "trainingOrg";
    }
    if (/培训地点|培训城市|培训地址/.test(key)) {
      return "trainingPlace";
    }
    if (/培训课程/.test(key)) {
      return "trainingCourse";
    }
    if (/培训获得证书|培训证书/.test(key)) {
      return "trainingCertificate";
    }
    if (/培训内容|培训描述/.test(key)) {
      return "trainingDescription";
    }
    if (/刊物名称|期刊名称|发表刊物/.test(key)) {
      return "publication";
    }
    if (/刊物层级|期刊层级/.test(key)) {
      return "publicationLevel";
    }
    if (/论文名称|论文题目|文章名称/.test(key)) {
      return "paperName";
    }
    if (/论文描述|论文摘要|论文说明/.test(key)) {
      return "paperDescription";
    }
    if (/专利.*(取得|获得|授权|申请|登记|公开|公告)?(日期|时间)|取得日期|授权日期|申请日期/.test(key) && /专利/.test(key)) {
      return "patentDate";
    }
    if (/论文.*(时间|日期)|发表时间|发表日期|出版时间/.test(key)) {
      return "paperDate";
    }
    if (/专利名称|专利题目/.test(key)) {
      return "patentName";
    }
    if (/专利编号|专利号/.test(key)) {
      return "patentNumber";
    }
    if (/专利类型/.test(key)) {
      return "patentType";
    }
    if (/专利成果|专利描述|专利说明/.test(key)) {
      return "patentResult";
    }
    if (/是否退休|有无退休/.test(key)) {
      return "retired";
    }
    if (/爱好及专长|特长爱好/.test(key)) {
      return "hobby";
    }
    if (/社会校园活动|社会活动|校园活动/.test(key)) {
      return "activity";
    }
    if (/受到奖励|学术成果|奖励学术成果/.test(key)) {
      return "achievement";
    }
    if (/自我评价|个人评价/.test(key)) {
      return "selfEvaluation";
    }
    if (/招聘信息来源|简历来源|信息来源/.test(key)) {
      return "source";
    }
    return "";
  }


  export function getFirstSemanticBucket(parts, category = "") {
    for (const part of parts || []) {
      const bucket = getSemanticBucket(part, category);
      if (bucket) {
        return bucket;
      }
    }
    return "";
  }


  export function getFieldSemanticBucket(field, fieldLabel, fieldCategory) {
    const contextualBucket = getContextualSemanticBucket(field, fieldLabel, fieldCategory);
    if (contextualBucket) {
      return contextualBucket;
    }

    // 标签本身能明确语义时优先采用，避免邻近噪声文本带偏。
    const labelOnlyBucket = getSemanticBucket(
      getFieldMatchLabel(field, fieldLabel) || field?.label || "",
      ""
    );
    if (labelOnlyBucket) {
      return labelOnlyBucket;
    }

    return getFirstSemanticBucket(
      [
        getFieldMatchLabel(field, fieldLabel),
        field?.label,
        field?.placeholder,
        field?.name,
        field?.id,
        field?.nearbyText,
        field?.groupText,
        getFieldOptionLabelsText(field, 180)
      ],
      fieldCategory
    );
  }


  export function getEntrySemanticBucket(entry) {
    return getFirstSemanticBucket(
      [
        entry?.label,
        entry?.subsection,
        ...(entry?.aliases || [])
      ],
      entry?.category
    );
  }


  export function canProjectEntryValueToFieldBucket(fieldBucket, entryBucket) {
    const projectionMap = {
      nativeProvince: ["nativePlace"],
      nativeCity: ["nativePlace"],
      sourceProvince: ["sourcePlace"],
      sourceCity: ["sourcePlace"],
      hukouProvince: ["hukouPlace"],
      hukouCity: ["hukouPlace"],
      workProvince: ["workPlace"],
      workCity: ["workPlace"],
      examProvince: ["examPlace"],
      examCity: ["examPlace"],
      currentResidenceCity: ["currentResidenceAddress"]
    };
    return (projectionMap[fieldBucket] || []).includes(entryBucket);
  }


  export function splitAdministrativeLocation(value) {
    const text = normalizeText(value, 160).replace(/\s+/g, "");
    if (!text) {
      return [];
    }

    const parts =
      text.match(
        /(?:香港特别行政区|澳门特别行政区|北京市|上海市|天津市|重庆市|[^省]+省|[^自治区]+自治区|[^特别行政区]+特别行政区|[^市]+市|[^区县旗州盟]+(?:区|县|旗|州|盟))/g
      ) || [];

    return parts.map((part) => normalizeText(part, 40)).filter(Boolean);
  }


  export function isMunicipalityLike(value) {
    return /^(北京市|上海市|天津市|重庆市|香港特别行政区|澳门特别行政区)$/.test(normalizeText(value, 40));
  }


  export function getProvinceLevelLocationPart(parts) {
    const first = normalizeText(parts?.[0] || "", 40);
    if (!first) {
      return "";
    }
    return /省|自治区|特别行政区|市$/.test(first) ? first : "";
  }


  export function getCityLevelLocationPart(parts) {
    const first = normalizeText(parts?.[0] || "", 40);
    const second = normalizeText(parts?.[1] || "", 40);
    if (!first) {
      return "";
    }
    if (isMunicipalityLike(first)) {
      return first;
    }
    if (/省|自治区|特别行政区/.test(first)) {
      return second || first;
    }
    if (/市$/.test(first)) {
      return first;
    }
    return second || first;
  }


  export function projectAdministrativeLocationValue(value, fieldBucket) {
    const parts = splitAdministrativeLocation(value);
    if (parts.length === 0) {
      return "";
    }

    if (/Province$/.test(fieldBucket)) {
      return getProvinceLevelLocationPart(parts);
    }
    if (/City$/.test(fieldBucket) || fieldBucket === "currentResidenceCity") {
      return getCityLevelLocationPart(parts) || getProvinceLevelLocationPart(parts);
    }
    return "";
  }


  export function areSemanticBucketsCompatible(fieldBucket, entryBucket) {
    if (!fieldBucket || !entryBucket) {
      return true;
    }
    return fieldBucket === entryBucket || canProjectEntryValueToFieldBucket(fieldBucket, entryBucket);
  }


  export function resolveEntryValueForField(field, entry, fieldLabel, fieldCategory) {
    const rawValue = entry?.value == null ? "" : String(entry.value).trim();
    if (!rawValue) {
      return "";
    }

    const fieldBucket = getFieldSemanticBucket(field, fieldLabel, fieldCategory);
    const entryBucket = getEntrySemanticBucket(entry);
    if (fieldBucket === entryBucket || !canProjectEntryValueToFieldBucket(fieldBucket, entryBucket)) {
      return rawValue;
    }

    return projectAdministrativeLocationValue(rawValue, fieldBucket);
  }


  export function getFamilyRelationFromText(value) {
    const text = compactText(value);
    if (!text) {
      return "";
    }
    if (/父亲|爸爸/.test(text)) {
      return "父亲";
    }
    if (/母亲|妈妈/.test(text)) {
      return "母亲";
    }
    if (/配偶|妻子|丈夫|爱人/.test(text)) {
      return "配偶";
    }
    if (/兄弟|姐妹|哥哥|姐姐|弟弟|妹妹/.test(text)) {
      return "兄弟姐妹";
    }
    if (/子女|儿子|女儿/.test(text)) {
      return "子女";
    }
    return "";
  }


  export function getFieldFamilyRelation(field) {
    const textRelation = getFamilyRelationFromText([
      field?.nearbyText,
      field?.section,
      field?.groupText,
      field?.label,
      field?.placeholder
    ].join(" "));
    if (textRelation) {
      return textRelation;
    }

    const element = getElementByFieldRuntimeId(field);
    const siblingRelation = getNearbyLabeledControlValue(element, /关系|与本人关系|亲属关系/);
    return getFamilyRelationFromText(siblingRelation);
  }


  export function getEntryFamilyRelation(entry) {
    return getFamilyRelationFromText([
      entry?.familyRelation,
      entry?.subsection,
      entry?.label,
      entry?.value,
      ...(entry?.aliases || [])
    ].join(" "));
  }


  export function requiresFamilyRelationGate(fieldLabel) {
    return isFamilyMemberDetailLabel(fieldLabel) && !isFamilyRelationLabel(fieldLabel);
  }


  export function isFamilyCandidateAllowed(field, entry, fieldLabel, fieldCategory) {
    if (!isFamilyScopedField(field, fieldLabel, fieldCategory)) {
      return true;
    }

    if (entry?.category !== "家庭信息") {
      return false;
    }

    if (!requiresFamilyRelationGate(fieldLabel)) {
      return true;
    }

    const fieldRelation = getFieldFamilyRelation(field);
    const entryRelation = getEntryFamilyRelation(entry);
    return Boolean(fieldRelation && entryRelation && fieldRelation === entryRelation);
  }


  export function getFamilyRelationMatchBonus(field, entry, fieldCategory) {
    const fieldLabel = field?.inferredLabel || inferFieldLabel(field);
    if (!isFamilyScopedField(field, fieldLabel, fieldCategory)) {
      return 0;
    }

    if (entry?.category !== "家庭信息") {
      return -999;
    }

    if (!requiresFamilyRelationGate(fieldLabel)) {
      return 0;
    }

    const fieldRelation = getFieldFamilyRelation(field);
    const entryRelation = getEntryFamilyRelation(entry);
    if (!fieldRelation || !entryRelation) {
      return -999;
    }
    return fieldRelation === entryRelation ? 18 : -999;
  }


  export function getElementByFieldRuntimeId(field) {
    if (!field?.fieldId) {
      return null;
    }
    try {
      return document.querySelector(`[${FIELD_ATTR}="${CSS.escape(field.fieldId)}"]`);
    } catch {
      return null;
    }
  }


  export function getNearbyLabeledControlValue(element, labelPattern) {
    const root = findRepeatItemRoot(element);
    if (!root) {
      return "";
    }

    const controls = Array.from(root.querySelectorAll(CONTROL_SELECTOR))
      .filter((item, index, array) => array.indexOf(item) === index)
      .filter((item) => !item.closest(`#${PANEL_ID}`))
      .filter(isVisible);

    for (const control of controls) {
      if (control === element) {
        continue;
      }
      const container = findFieldContainer(control);
      const label = normalizeFieldLabelText(extractFieldContainerLabel(container) || getAdapterLabelText(control) || getNearbyText(control));
      if (labelPattern.test(label)) {
        const value = getControlCurrentValue(control);
        if (value) {
          return value;
        }
      }
    }

    return "";
  }


  export function isSemanticallyIncompatible(field, entry, fieldLabel, fieldCategory) {
    const fieldBucket = getFieldSemanticBucket(field, fieldLabel, fieldCategory);
    const entryBucket = getEntrySemanticBucket(entry);

    if (areSemanticBucketsCompatible(fieldBucket, entryBucket)) {
      return false;
    }

    return true;
  }


  export function getEntryOccurrenceIndex(entry) {
    const text = normalizeText([entry?.subsection, entry?.category].filter(Boolean).join(" "), 120);
    const match = text.match(/(?:经历|信息|证书|奖惩|家庭|教育|工作\/实习|实习|项目|社团|学生工作)?\s*(\d+)/);
    if (!match) {
      return 0;
    }
    return Number(match[1]) || 0;
  }


  export function isRepeatGroupOccurrenceMismatch(field, entry, fieldCategory = "") {
    const category = fieldCategory || field?.inferredCategory || "";
    if (category === "家庭信息" || entry?.category === "家庭信息") {
      return false;
    }
    const groupIndex = Number(field?.repeatGroupIndex || 0);
    const itemIndex = Number(entry?.itemOccurrenceIndex || 0);
    return Boolean(groupIndex > 0 && itemIndex > 0 && groupIndex !== itemIndex);
  }


  export function getOccurrenceMatchBonus(field, entry) {
    const groupIndex = Number(field?.repeatGroupIndex || 0);
    const itemIndex = Number(entry?.itemOccurrenceIndex || 0);
    if (entry?.category !== "家庭信息" && groupIndex && itemIndex) {
      return groupIndex === itemIndex ? 30 : -30;
    }

    const fieldIndex = Number(field?.fieldOccurrenceIndex || 0);
    const fieldTotal = Number(field?.fieldOccurrenceTotal || 0);
    const entryIndex = getEntryOccurrenceIndex(entry);

    if (!fieldIndex || fieldTotal <= 1 || !entryIndex) {
      return 0;
    }

    return fieldIndex === entryIndex ? 18 : -14;
  }


  export function buildCandidateLabels(fieldLabel, fieldCategory) {
    const labels = new Set();
    const normalized = normalizeText(fieldLabel, 120);
    if (normalized) {
      labels.add(normalized);
      labels.add(normalizeMatchKey(normalized));
    }

    const base = normalizeMatchKey(normalized);
    const add = (values) => {
      for (const value of values || []) {
        const text = normalizeText(value, 120);
        if (text) {
          labels.add(text);
          labels.add(normalizeMatchKey(text));
        }
      }
    };

    const mapped = [];
    for (const [key, aliases] of Object.entries(PROFILE_LABEL_ALIASES)) {
      if (normalizeMatchKey(key) === base || key === normalized) {
        mapped.push(key, ...aliases);
      }
    }
    add(mapped);

    const translated = ENGLISH_FIELD_LABELS[base];
    if (translated) {
      add([translated, ...(PROFILE_LABEL_ALIASES[translated] || [])]);
    }

    return Array.from(labels).filter(Boolean);
  }


  export function shouldUseRepeatGroupContext(field, fieldLabel, fieldCategory) {
    if (!field?.groupText) {
      return false;
    }

    const labelKey = normalizeMatchKey(fieldLabel || field?.label || "");
    if (!labelKey || isGenericFieldLabel(fieldLabel) || isOptionOnlyLabel(fieldLabel)) {
      return true;
    }

    if (["家庭信息", "绩效考核", "教育经历", "实习经历", "工作经历", "项目经历"].includes(fieldCategory)) {
      return true;
    }

    return /^(姓名|电话|手机号|联系方式|工作单位|单位名称|公司|职务|职位|岗位|地址|住址|联系地址|通讯地址|关系|联系人|证明人|推荐人|学校|专业|学历|学位|部门|地点|城市|开始时间|结束时间)$/.test(labelKey);
  }


  export function scoreAutofillCandidate(field, entry, fieldLabel, fieldCategory) {
    if (!field || !entry) {
      return 0;
    }

    const familyScoped = isFamilyScopedField(field, fieldLabel, fieldCategory);
    if (familyScoped && entry.category !== "家庭信息") {
      return 0;
    }

    if (isRepeatGroupOccurrenceMismatch(field, entry, fieldCategory)) {
      return 0;
    }

    const matchLabel = getFieldMatchLabel(field, fieldLabel);
    const optionText = getFieldOptionLabelsText(field, 180);
    const useGroupContext = shouldUseRepeatGroupContext(field, matchLabel, fieldCategory);
    const fieldText = compactText([
      matchLabel,
      field.nearbyText,
      field.placeholder,
      field.name,
      field.id,
      optionText,
      familyScoped || useGroupContext ? field.groupText : ""
    ].join(" "));
    const entryText = compactText([entry.label, entry.subsection, entry.category, ...(entry.aliases || [])].join(" "));
    if (!fieldText || !entryText) {
      return 0;
    }

    if (isExplanatoryField(fieldText) && !isExplanatoryEntry(entryText)) {
      return 0;
    }

    if (!isCategoryCompatibleForMapping(fieldCategory, entry.category)) {
      return 0;
    }

    if (isSemanticallyIncompatible(field, entry, fieldLabel, fieldCategory)) {
      return 0;
    }

    if (!isFamilyCandidateAllowed(field, entry, fieldLabel, fieldCategory)) {
      return 0;
    }

    const relationBonus = getFamilyRelationMatchBonus(field, entry, fieldCategory);
    if (relationBonus <= -999) {
      return 0;
    }

    const candidateLabels = buildCandidateLabels(matchLabel, fieldCategory);
    let directScore = 0;

    directScore = Math.max(directScore, textMatchScore(fieldText, entry.label));
    directScore = Math.max(directScore, textMatchScore(fieldText, entry.subsection));
    directScore = Math.max(directScore, textMatchScore(matchLabel, entry.label));
    directScore = Math.max(directScore, textMatchScore(matchLabel, entry.subsection));

    for (const alias of entry.aliases || []) {
      directScore = Math.max(directScore, textMatchScore(fieldText, alias));
      directScore = Math.max(directScore, textMatchScore(matchLabel, alias));
    }

    for (const candidateLabel of candidateLabels) {
      directScore = Math.max(directScore, textMatchScore(entryText, candidateLabel));
      directScore = Math.max(directScore, textMatchScore(entry.label, candidateLabel));
    }

    if (directScore <= 0) {
      return 0;
    }

    let score = directScore * 10;
    const fieldBucket = getFieldSemanticBucket(field, fieldLabel, fieldCategory);
    const entryBucket = getEntrySemanticBucket(entry);
    if (fieldBucket && entryBucket && fieldBucket === entryBucket) {
      score += 8;
    }
    score += relationBonus;
    score += textMatchScore(fieldText, entry.category) * 2;
    score += textMatchScore(fieldText, entry.subsection) * 8;

    score += getEntryCategoryBonus(fieldCategory, entry.category);

    if (normalizeMatchKey(entry.label) === normalizeMatchKey(matchLabel)) {
      score += 8;
    }
    score += getOccurrenceMatchBonus(field, entry);

    if (field.required) {
      score += 2;
    }

    if (field.hasCurrentValue) {
      score -= 5;
    }

    if (entry.hasValue) {
      score += 1;
    }

    if (/上传|附件|照片|证件照|简历附件/.test(fieldText)) {
      score = -999;
    }

    if (/是否|有无|能否|接受|服从/.test(fieldText) && entry.category === "有关声明") {
      score += 6;
    }

    if (/出生日期|出生年月|开始时间|结束时间|取得毕业证时间|获取日期|竞赛时间/.test(fieldText) && /日期|时间|年月/.test(entry.label)) {
      score += 5;
    }

    return score;
  }


  export function guessAutofillValueFieldType(field) {
    const labelText = compactText([getFieldMatchLabel(field, field?.inferredLabel || inferFieldLabel(field)), field?.label, field?.placeholder].join(" "));
    const optionText = getFieldOptionLabelsText(field, 160);
    const contextText = compactText([field?.nearbyText, field?.section, field?.groupText, optionText].join(" "));

    // DOM 级判定优先：控件本身即日期选择器或下拉
    try {
      const element = field ? getElementByFieldRuntimeId(field) : null;
      if (element?.closest?.(".ant-picker,[class*='picker'],.el-date-editor,.arco-picker")) {
        return "date";
      }
      if (element?.closest?.(".ant-select,.el-select,.arco-select,.t-select")) {
        return "choice";
      }
    } catch {
      // DOM 不可用时退回标签判定
    }

    if (/开始时间|结束时间|起止时间|起止日期|入学时间|毕业时间|出生日期|出生年月|取得毕业证时间|获取日期|取得日期|获得日期|授权日期|发表日期|登记日期|取得时间|获得时间|竞赛时间|获奖时间|有效期|时间段|日期|年月|年份/.test(labelText)) {
      return "date";
    }
    if (/是否|有无|能否|接受|服从|未参加|参加过|长期有效|填写有效期/.test(labelText)) {
      return "choice";
    }
    if (/性别/.test(labelText)) {
      return "choice";
    }
    if (field?.type === "combobox" || field?.type === "radio" || field?.type === "checkbox") {
      return "choice";
    }
    if (/男|女|是|否|有|无|未婚|已婚|离婚|丧偶|本科|硕士|博士|父亲|母亲|配偶|党员|团员|群众/.test(optionText)) {
      return "choice";
    }
    if (
      !labelText &&
      /开始时间|结束时间|起止时间|入学时间|毕业时间|出生日期|出生年月|取得毕业证时间|获取日期|取得日期|取得时间|竞赛时间|获得时间|有效期|日期|年月/.test(contextText)
    ) {
      return "date";
    }
    if (
      !labelText &&
      /是否|有无|能否|接受|服从|未参加|参加过|长期有效|填写有效期|性别/.test(contextText)
    ) {
      return "choice";
    }
    if (/证书|语言|学历|学位|民族|政治面貌|生源地|居住地|地址|院校|院系|学校|单位|部门|职务|岗位/.test(labelText)) {
      return "text";
    }
    return "text";
  }


  export function normalizeControlKind(currentType, aiKind) {
    const type = String(currentType || "").toLowerCase();
    const kind = String(aiKind || "").toLowerCase();

    if (!kind || kind === "unknown") {
      return type || "text";
    }

    if (["text", "textarea", "select", "search-select", "radio", "checkbox", "date", "file"].includes(kind)) {
      return kind === "search-select" ? "combobox" : kind;
    }

    if (kind.includes("select")) {
      return "select";
    }
    if (kind.includes("radio")) {
      return "radio";
    }
    if (kind.includes("checkbox")) {
      return "checkbox";
    }
    if (kind.includes("date")) {
      return "date";
    }
    if (kind.includes("search")) {
      return "combobox";
    }

    return type || "text";
  }


  export function getAutoFillScoreThreshold(field, fieldLabel, fieldCategory) {
    if (isFamilyScopedField(field, fieldLabel, fieldCategory) && requiresFamilyRelationGate(fieldLabel)) {
      return field.hasCurrentValue ? 90 : 62;
    }
    return field.hasCurrentValue ? 84 : 55;
  }


  export function createAutofillCandidate(field, entry, score) {
    const fieldLabel = field?.inferredLabel || inferFieldLabel(field);
    const fieldCategory = field?.inferredCategory || inferMatchSection(field);
    const value = resolveEntryValueForField(field, entry, fieldLabel, fieldCategory);
    const confidence = score >= 40 ? Math.max(0, Math.min(0.99, 0.45 + score / 100)) : Math.max(0, score / 120);
    const text = compactText([fieldLabel, fieldCategory, field.nearbyText, field.placeholder, field.name, field.id].join(" "));
    const writeMode = guessAutofillValueFieldType(field);
    const autoFillScoreThreshold = getAutoFillScoreThreshold(field, fieldLabel, fieldCategory);
    const alreadyMatches = valuesLookEquivalent(field.currentValue, value);
    // 单选/复选控件标签仍是裸选项词（是/否/男/女）时无法确认题目含义，提高自动填写门槛
    const bareBinaryChoice =
      ["radio", "checkbox"].includes(field?.type) && isOptionOnlyLabel(fieldLabel || field?.label || "");
    const shouldAutoFill =
      (alreadyMatches || score >= (bareBinaryChoice ? Math.max(autoFillScoreThreshold, 70) : autoFillScoreThreshold)) &&
      value !== "" &&
      field.canFill &&
      !/上传|附件|照片|证件照|简历附件/.test(text);

    return {
      id: `candidate_${field.fieldId}`,
      fieldId: field.fieldId,
      field,
      fieldLabel,
      fieldCategory,
      sourceLabel: entry?.label || "",
      sourceCategory: entry?.category || "",
      sourceSubsection: entry?.subsection || "",
      sourceItemId: entry?.itemId || "",
      sourceItemOccurrenceIndex: Number(entry?.itemOccurrenceIndex || 0),
      value,
      preview: formatCandidateValue(value, 140),
      confidence,
      writeMode,
      mappingSource: "本地规则",
      reason: "",
      shouldAutoFill,
      canAutoFill: Boolean(value) && field.canFill && (alreadyMatches || score >= 32),
      alreadyMatches,
      warning: buildCandidateWarning(field, entry, score, writeMode),
      score
    };
  }


  export function createAiAutofillCandidate(mapping, scan, entries) {
    const field = getScanFieldById(scan, mapping?.fieldId);
    const entry = getProfileEntryByPath(entries, mapping?.sourcePath);
    if (!field || !entry?.hasValue) {
      return null;
    }

    const fieldLabel = field?.inferredLabel || inferFieldLabel(field);
    const fieldCategory = field?.inferredCategory || inferMatchSection(field);
    if (!isCategoryCompatibleForMapping(fieldCategory, entry.category)) {
      return null;
    }
    if (isSemanticallyIncompatible(field, entry, fieldLabel, fieldCategory)) {
      return null;
    }
    if (!isFamilyCandidateAllowed(field, entry, fieldLabel, fieldCategory)) {
      return null;
    }
    if (isRepeatGroupOccurrenceMismatch(field, entry, fieldCategory)) {
      return null;
    }

    const confidence = Math.max(0, Math.min(1, Number(mapping.confidence || 0)));
    const score = Math.round(confidence * 100);
    const candidate = createAutofillCandidate(field, entry, Math.max(score, 35));
    if (!candidate.value) {
      return null;
    }
    candidate.confidence = confidence;
    candidate.score = score;
    candidate.mappingSource = "AI 优先匹配";
    candidate.reason = normalizeText(mapping.reason || "", 160);
    candidate.shouldAutoFill = (candidate.alreadyMatches || confidence >= (field.hasCurrentValue ? 0.86 : 0.68)) && Boolean(candidate.value) && field.canFill;
    candidate.canAutoFill = (candidate.alreadyMatches || confidence >= 0.42) && Boolean(candidate.value) && field.canFill;
    candidate.warning = buildAiCandidateWarning(candidate, mapping);
    return candidate;
  }


  export function buildAiCandidateWarning(candidate, mapping) {
    const notes = [];
    if (candidate.field?.hasCurrentValue) {
      notes.push(candidate.shouldAutoFill ? "当前字段已有内容，自动填写时会覆盖" : "当前字段已有内容，已转为待处理");
    }
    if (candidate.writeMode !== "text") {
      notes.push(candidate.writeMode === "date" ? "日期字段需要核对格式" : "选择控件需要核对选项");
    }
    if (candidate.confidence < 0.68) {
      notes.push("AI 判断不够确定，已转为待处理");
    }
    if (mapping?.reason) {
      notes.push(`原因：${normalizeText(mapping.reason, 120)}`);
    }
    return notes.join("；");
  }


  export function buildCandidateWarning(field, entry, score, writeMode) {
    const notes = [];
    if (!field.canFill) {
      notes.push("当前控件暂不支持自动填写");
    }
    if (field.hasCurrentValue) {
      notes.push(score >= 84 ? "当前字段已有内容，自动填写时会覆盖" : "当前字段已有内容，已转为待处理");
    }
    if (writeMode !== "text") {
      if (writeMode === "date") {
        notes.push("日期字段需要核对格式");
      } else {
        notes.push("可能需要手动点开选择，已转为待处理");
      }
    }
    if (score < 40) {
      notes.push("匹配不够确定，已转为待处理");
    }
    if (!entry?.hasValue) {
      notes.push("本地资料未填写");
    }
    return notes.join("；");
  }


  export function formatCandidateValue(value, maxLength = 120) {
    if (value == null || value === "") {
      return "";
    }
    if (typeof value === "string") {
      return normalizeText(value, maxLength);
    }
    if (typeof value === "object") {
      try {
        return normalizeText(JSON.stringify(value), maxLength);
      } catch {
        return normalizeText(String(value), maxLength);
      }
    }
    return normalizeText(String(value), maxLength);
  }


  export function normalizeComparableValue(value) {
    const text = normalizeText(value, 120);
    if (!text) {
      return "";
    }

    return normalizeChoiceLabel(normalizeDateValue(text))
      .replace(/大学本科/g, "本科")
      .replace(/学校级/g, "校级")
      .replace(/学院级/g, "院级")
      .replace(/离异/g, "离婚")
      .replace(/厘米|cm|CM|千克|公斤|kg|KG|万元|万/g, "");
  }


  export function valuesLookEquivalent(left, right) {
    const normalizedLeft = normalizeComparableValue(left);
    const normalizedRight = normalizeComparableValue(right);
    if (!normalizedLeft || !normalizedRight) {
      return false;
    }
    return (
      normalizedLeft === normalizedRight ||
      normalizedLeft.includes(normalizedRight) ||
      normalizedRight.includes(normalizedLeft)
    );
  }