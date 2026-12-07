import { compactPatrolText, dedupePatrolTerms } from "./text";

type CityGroup = { canonical: string; aliases: readonly string[] };

const CITY_GROUPS: readonly CityGroup[] = [
  { canonical: "北京", aliases: ["北京", "北京市", "beijing"] },
  { canonical: "上海", aliases: ["上海", "上海市", "shanghai"] },
  { canonical: "天津", aliases: ["天津", "天津市", "tianjin"] },
  { canonical: "重庆", aliases: ["重庆", "重庆市", "chongqing"] },
  { canonical: "广州", aliases: ["广州", "广州市", "guangzhou"] },
  { canonical: "深圳", aliases: ["深圳", "深圳市", "shenzhen"] },
  { canonical: "杭州", aliases: ["杭州", "杭州市", "hangzhou"] },
  { canonical: "成都", aliases: ["成都", "成都市", "chengdu"] },
  { canonical: "南京", aliases: ["南京", "南京市", "nanjing"] },
  { canonical: "苏州", aliases: ["苏州", "苏州市", "suzhou"] },
  { canonical: "武汉", aliases: ["武汉", "武汉市", "wuhan"] },
  { canonical: "西安", aliases: ["西安", "西安市", "xian", "xi'an"] },
  { canonical: "长沙", aliases: ["长沙", "长沙市", "changsha"] },
  { canonical: "合肥", aliases: ["合肥", "合肥市", "hefei"] },
  { canonical: "厦门", aliases: ["厦门", "厦门市", "xiamen"] },
  { canonical: "福州", aliases: ["福州", "福州市", "fuzhou"] },
  { canonical: "青岛", aliases: ["青岛", "青岛市", "qingdao"] },
  { canonical: "济南", aliases: ["济南", "济南市", "jinan"] },
  { canonical: "郑州", aliases: ["郑州", "郑州市", "zhengzhou"] },
  { canonical: "东莞", aliases: ["东莞", "东莞市", "dongguan"] },
  { canonical: "佛山", aliases: ["佛山", "佛山市", "foshan"] },
  { canonical: "宁波", aliases: ["宁波", "宁波市", "ningbo"] },
  { canonical: "无锡", aliases: ["无锡", "无锡市", "wuxi"] },
  { canonical: "昆明", aliases: ["昆明", "昆明市", "kunming"] },
  { canonical: "大连", aliases: ["大连", "大连市", "dalian"] },
  { canonical: "沈阳", aliases: ["沈阳", "沈阳市", "shenyang"] },
  { canonical: "哈尔滨", aliases: ["哈尔滨", "哈尔滨市", "harbin"] },
  { canonical: "长春", aliases: ["长春", "长春市", "changchun"] },
  { canonical: "南昌", aliases: ["南昌", "南昌市", "nanchang"] },
  { canonical: "贵阳", aliases: ["贵阳", "贵阳市", "guiyang"] },
  { canonical: "南宁", aliases: ["南宁", "南宁市", "nanning"] },
  { canonical: "石家庄", aliases: ["石家庄", "石家庄市", "shijiazhuang"] },
  { canonical: "太原", aliases: ["太原", "太原市", "taiyuan"] },
  { canonical: "兰州", aliases: ["兰州", "兰州市", "lanzhou"] },
  { canonical: "乌鲁木齐", aliases: ["乌鲁木齐", "乌鲁木齐市", "urumqi", "wulumuqi"] },
  { canonical: "呼和浩特", aliases: ["呼和浩特", "呼和浩特市", "hohhot", "huhehaote"] },
  { canonical: "拉萨", aliases: ["拉萨", "拉萨市", "lhasa", "lasa"] },
  { canonical: "银川", aliases: ["银川", "银川市", "yinchuan"] },
  { canonical: "西宁", aliases: ["西宁", "西宁市", "xining"] },
  { canonical: "海口", aliases: ["海口", "海口市", "haikou"] },
  { canonical: "香港", aliases: ["香港", "hongkong", "hong kong", "hk"] },
  { canonical: "澳门", aliases: ["澳门", "macau", "macao"] },
  { canonical: "台北", aliases: ["台北", "台北市", "taipei"] },
];

const PROVINCE_GROUPS: readonly { canonical: string; aliases: readonly string[]; cities: readonly string[] }[] = [
  { canonical: "广东", aliases: ["广东", "广东省", "guangdong"], cities: ["广州", "深圳", "珠海", "东莞", "佛山", "中山", "惠州", "汕头"] },
  { canonical: "浙江", aliases: ["浙江", "浙江省", "zhejiang"], cities: ["杭州", "宁波", "温州", "嘉兴", "绍兴", "金华"] },
  { canonical: "江苏", aliases: ["江苏", "江苏省", "jiangsu"], cities: ["南京", "苏州", "无锡", "常州", "南通", "徐州"] },
  { canonical: "山东", aliases: ["山东", "山东省", "shandong"], cities: ["青岛", "济南", "烟台", "潍坊"] },
  { canonical: "四川", aliases: ["四川", "四川省", "sichuan"], cities: ["成都", "绵阳", "德阳"] },
  { canonical: "湖北", aliases: ["湖北", "湖北省", "hubei"], cities: ["武汉", "宜昌", "襄阳"] },
  { canonical: "陕西", aliases: ["陕西", "陕西省", "shaanxi"], cities: ["西安", "咸阳"] },
  { canonical: "湖南", aliases: ["湖南", "湖南省", "hunan"], cities: ["长沙", "株洲", "湘潭"] },
  { canonical: "安徽", aliases: ["安徽", "安徽省", "anhui"], cities: ["合肥", "芜湖"] },
  { canonical: "福建", aliases: ["福建", "福建省", "fujian"], cities: ["厦门", "福州", "泉州"] },
  { canonical: "河南", aliases: ["河南", "河南省", "henan"], cities: ["郑州", "洛阳"] },
  { canonical: "云南", aliases: ["云南", "云南省", "yunnan"], cities: ["昆明"] },
  { canonical: "辽宁", aliases: ["辽宁", "辽宁省", "liaoning"], cities: ["大连", "沈阳"] },
  { canonical: "黑龙江", aliases: ["黑龙江", "黑龙江省", "heilongjiang"], cities: ["哈尔滨"] },
  { canonical: "吉林", aliases: ["吉林", "吉林省", "jilin"], cities: ["长春"] },
  { canonical: "江西", aliases: ["江西", "江西省", "jiangxi"], cities: ["南昌"] },
  { canonical: "贵州", aliases: ["贵州", "贵州省", "guizhou"], cities: ["贵阳"] },
  { canonical: "广西", aliases: ["广西", "广西壮族自治区", "guangxi"], cities: ["南宁", "桂林", "柳州"] },
  { canonical: "河北", aliases: ["河北", "河北省", "hebei"], cities: ["石家庄", "唐山", "保定"] },
  { canonical: "山西", aliases: ["山西", "山西省", "shanxi"], cities: ["太原"] },
  { canonical: "甘肃", aliases: ["甘肃", "甘肃省", "gansu"], cities: ["兰州"] },
  { canonical: "新疆", aliases: ["新疆", "新疆维吾尔自治区", "xinjiang"], cities: ["乌鲁木齐"] },
  { canonical: "内蒙古", aliases: ["内蒙古", "内蒙古自治区", "inner mongolia", "neimenggu"], cities: ["呼和浩特", "包头"] },
  { canonical: "西藏", aliases: ["西藏", "西藏自治区", "xizang", "tibet"], cities: ["拉萨"] },
  { canonical: "宁夏", aliases: ["宁夏", "宁夏回族自治区", "ningxia"], cities: ["银川"] },
  { canonical: "青海", aliases: ["青海", "青海省", "qinghai"], cities: ["西宁"] },
  { canonical: "海南", aliases: ["海南", "海南省", "hainan"], cities: ["海口", "三亚"] },
];

const REMOTE_MARKERS = ["远程", "远程办公", "居家办公", "在家办公", "remote", "workfromhome", "wfh"];
const UNRESTRICTED_MARKERS = ["全国", "多地", "不限", "多城市", "全国各地", "multiplecities", "multiplelocations", "variouslocations"];

function compactAll(values: readonly string[]): string[] {
  return values.map((value) => compactPatrolText(value)).filter(Boolean);
}

function groupMatchesName(group: CityGroup, nameKey: string): boolean {
  return compactAll(group.aliases).some((alias) => alias === nameKey);
}

function cityAliases(canonicalCity: string): string[] {
  const group = CITY_GROUPS.find((entry) => entry.canonical === canonicalCity);
  return group ? [...group.aliases] : [canonicalCity];
}

function aliasesForDesiredLocation(raw: string): string[] {
  const cleaned = dedupePatrolTerms([raw], 1)[0] ?? "";
  const key = compactPatrolText(cleaned);
  if (!key) return [];

  const city = CITY_GROUPS.find((group) => groupMatchesName(group, key));
  if (city) return [...city.aliases];

  const province = PROVINCE_GROUPS.find((group) =>
    compactAll(group.aliases).some((alias) => alias === key),
  );
  if (province) {
    return [
      ...province.aliases,
      ...province.cities.flatMap((cityName) => cityAliases(cityName)),
    ];
  }

  const variants = [cleaned];
  if (cleaned.endsWith("市") || cleaned.endsWith("省")) variants.push(cleaned.slice(0, -1));
  if (!cleaned.endsWith("市") && key.length <= 4) variants.push(`${cleaned}市`);
  return variants;
}

function containsRemoteMarker(value: string): boolean {
  const key = compactPatrolText(value);
  return compactAll(REMOTE_MARKERS).some((marker) => key.includes(marker));
}

function isUnrestrictedLocation(value: string): boolean {
  const key = compactPatrolText(value);
  return compactAll(UNRESTRICTED_MARKERS).some((marker) => key.includes(marker));
}

/**
 * City gate. Missing/ambiguous city text is deliberately allowed so list
 * pages without a location column are not silently killed; remote is a
 * separate opt-in location rather than implicitly matching every city.
 */
export function passesPatrolLocationFilter(
  locationText: string | null | undefined,
  desiredLocations: readonly string[] | null | undefined,
): boolean {
  const desired = dedupePatrolTerms(desiredLocations ?? []);
  if (desired.length === 0) return true;
  if (desired.some((entry) => isUnrestrictedLocation(entry))) return true;

  const location = typeof locationText === "string" ? locationText.trim() : "";
  if (!location) return true;
  if (isUnrestrictedLocation(location)) return true;

  const locationKey = compactPatrolText(location);
  if (!locationKey) return true;

  for (const desiredEntry of desired) {
    const desiredIsRemote = containsRemoteMarker(desiredEntry);
    if (desiredIsRemote) {
      if (containsRemoteMarker(location)) return true;
      continue;
    }
    const aliases = aliasesForDesiredLocation(desiredEntry);
    if (compactAll(aliases).some((alias) => locationKey.includes(alias))) return true;
  }
  return false;
}
