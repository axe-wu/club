const pinyinCollator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");

// CLDR zh-Hans-CN-u-co-pinyin 410 个标准音节下界字（按排序序排列，零外部依赖覆盖全量 CJK 统一表意文字）。
const RAW_SYLLABLE_BOUNDARIES =
  "a:吖 ai:哎 an:安 ang:肮 ao:凹 ba:丷 bai:挀 ban:扳 bang:邦 bao:勹 bei:卑 ben:奔 beng:伻 bi:屄 bian:边 biao:灬 bie:憋 bin:汃 bing:冫 bo:癶 bu:峬 ca:嚓 cai:偲 can:参 cang:仓 cao:撡 ce:冊 cen:嵾 ceng:曽 cha:叉 chai:芆 chan:辿 chang:伥 chao:抄 che:车 chen:抻 cheng:阷 chi:吃 chong:充 chou:抽 chu:出 chua:歘 chuai:揣 chuan:巛 chuang:刅 chui:吹 chun:旾 chuo:逴 ci:呲 cong:匆 cou:凑 cu:粗 cuan:汆 cui:崔 cun:邨 cuo:搓 da:咑 dai:呆 dan:丹 dang:当 dao:刀 de:嘚 den:扥 deng:灯 di:氐 dia:嗲 dian:敁 diao:刁 die:爹 ding:丁 diu:丟 dong:东 dou:吺 du:厾 duan:耑 dui:垖 dun:吨 duo:多 e:妸 ei:诶 en:奀 eng:鞥 er:儿 fa:发 fan:帆 fang:匚 fei:飞 fen:分 feng:丰 fiao:覅 fo:仏 fou:紑 fu:夫 ga:旮 gai:侅 gan:甘 gang:冈 gao:皋 ge:戈 gei:给 gen:根 geng:刯 gong:工 gou:勾 gu:估 gua:瓜 guai:乖 guan:关 guang:欟 gui:归 gun:丨 guo:呙 ha:哈 hai:咍 han:佄 hang:夯 hao:茠 he:诃 hei:黒 hen:拫 heng:亨 hong:叿 hou:齁 hu:乎 hua:花 huai:怀 huan:欢 huang:巟 hui:灰 hun:昏 huo:吙 ji:丌 jia:加 jian:戋 jiang:江 jiao:艽 jie:阶 jin:巾 jing:坕 jiong:冂 jiu:丩 ju:凥 juan:姢 jue:噘 jun:军 ka:咔 kai:开 kan:刊 kang:忼 kao:尻 ke:匼 kei:剋 ken:肎 keng:劥 kong:空 kou:抠 ku:扝 kua:夸 kuai:蒯 kuan:宽 kuang:匡 kui:亏 kun:坤 kuo:扩 la:垃 lai:来 lan:兰 lang:啷 lao:捞 le:仂 lei:勒 leng:崚 li:哩 lia:俩 lian:奁 liang:良 liao:撩 lie:毟 lin:拎 ling:伶 liu:溜 long:龙 lou:瞜 lu:噜 luan:娈 lue:掠 lun:抡 luo:啰 lo:囖 ma:妈 mai:埋 man:嫚 mang:牤 mao:猫 me:嚒 mei:呅 men:椚 meng:掹 mi:咪 mian:宀 miao:喵 mie:乜 min:民 ming:名 miu:谬 mo:摸 mou:哞 mu:毪 na:拏 nai:腉 nan:囡 nang:囔 nao:孬 ne:疒 nei:娞 nen:恁 neng:能 ni:妮 nian:拈 niang:娘 niao:鸟 nie:捏 nin:囜 ning:宁 niu:妞 nong:农 nou:羺 nu:奴 nuan:奻 nue:疟 nun:黁 nuo:郍 o:喔 ou:讴 pa:妑 pai:拍 pan:眅 pang:乓 pao:抛 pei:呸 pen:喷 peng:匉 pi:丕 pian:囨 piao:剽 pie:氕 pin:姘 ping:乒 po:钋 pou:剖 pu:仆 qi:七 qia:掐 qian:千 qiang:呛 qiao:悄 qie:苆 qin:亲 qing:靑 qiong:卭 qiu:丘 qu:区 quan:奍 que:炔 qun:夋 ran:呥 rang:穣 rao:娆 re:惹 ren:人 reng:扔 ri:日 rong:戎 rou:厹 ru:嶿 rua:挼 ruan:堧 rui:婑 run:瞤 ruo:捼 sa:仨 sai:毢 san:三 sang:桒 sao:掻 se:閪 sen:森 seng:僧 sha:杀 shai:筛 shan:山 shang:伤 shao:弰 she:奢 shei:谁 shen:申 sheng:升 shi:尸 shou:収 shu:书 shua:刷 shuai:衰 shuan:闩 shuang:双 shui:脽 shun:吮 shuo:说 si:厶 song:忪 sou:凁 su:苏 suan:狻 sui:夊 sun:孙 suo:唆 ta:他 tai:囼 tan:坍 tang:汤 tao:夲 te:忑 teng:熥 ti:剔 tian:天 tiao:旫 tie:帖 ting:厅 tong:囲 tou:偷 tu:凸 tuan:湍 tui:推 tun:吞 tuo:乇 wa:屲 wai:歪 wan:弯 wang:尢 wei:危 wen:昷 weng:翁 wo:挝 wu:乌 xi:夕 xia:呷 xian:仙 xiang:乡 xiao:灱 xie:些 xin:忄 xing:星 xiong:凶 xiu:休 xu:吁 xuan:吅 xue:削 xun:坃 ya:丫 yan:恹 yang:央 yao:幺 ye:倻 yi:一 yin:囙 ying:应 yo:哟 yong:佣 you:蒏 yu:込 yuan:囦 yue:曰 yun:晕 za:帀 zai:災 zan:兂 zang:匨 zao:傮 ze:则 zei:贼 zen:怎 zeng:増 zha:扎 zhai:夈 zhan:枬 zhang:张 zhao:佋 zhe:蜇 zhen:贞 zheng:凧 zhi:之 zhong:中 zhou:州 zhu:朱 zhua:抓 zhuai:跩 zhuan:专 zhuang:妆 zhui:隹 zhun:宒 zhuo:拙 zi:乲 zong:宗 zou:邹 zu:租 zuan:钻 zui:厜 zun:尊 zuo:嘬";

const SYLLABLE_BOUNDARIES: ReadonlyArray<readonly [syllable: string, boundary: string]> =
  RAW_SYLLABLE_BOUNDARIES.split(" ").map((entry) => {
    const [syllable, boundary] = entry.split(":");
    return [syllable!, boundary!] as const;
  });

const POLYPHONES: Readonly<Record<string, ReadonlyArray<string>>> = {
  阿: ["a", "e"],
  柏: ["bai", "bo"],
  薄: ["bo", "bao"],
  曾: ["zeng", "ceng"],
  查: ["cha", "zha"],
  长: ["chang", "zhang"],
  朝: ["chao", "zhao"],
  重: ["chong", "zhong"],
  仇: ["qiu", "chou"],
  单: ["dan", "shan"],
  都: ["du", "dou"],
  繁: ["fan", "po"],
  盖: ["gai", "ge"],
  和: ["he", "huo"],
  华: ["hua"],
  解: ["jie", "xie"],
  乐: ["le", "yue"],
  陆: ["lu"],
  娜: ["na"],
  宁: ["ning"],
  朴: ["piao", "pu"],
  茜: ["qian", "xi"],
  区: ["qu", "ou"],
  任: ["ren"],
  沈: ["shen"],
  盛: ["sheng"],
  万: ["wan"],
  尉: ["yu", "wei"],
  行: ["xing", "hang"],
  殷: ["yin"],
  藏: ["cang", "zang"],
  种: ["zhong", "chong"],
};

const HAN_CHAR_PATTERN = /\p{Script=Han}/u;
const ASCII_TOKEN_PATTERN = /[a-z0-9]+/gu;
const charSyllableCache = new Map<string, ReadonlyArray<string>>();
const CHAR_CACHE_LIMIT = 4096;

interface PreparedCandidateText {
  readonly norm: string;
  readonly chars: ReadonlyArray<string>;
  readonly charSet: ReadonlySet<string>;
  readonly tokens: ReadonlyArray<ReadonlyArray<string>>;
  readonly primaries: ReadonlyArray<string>;
  readonly primaryLengths: Int32Array;
  readonly primaryMasks: Int32Array;
  readonly pinyin: string;
  readonly pinyinMask: number;
  readonly initials: string;
}

function asciiLetterMask(text: string): number {
  let mask = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 97 && c <= 122) mask |= 1 << (c - 97);
    else if (c >= 48 && c <= 57) mask |= 1 << 26;
  }
  return mask;
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

const preparedTextCache = new Map<string, PreparedCandidateText>();
const TEXT_CACHE_LIMIT = 4096;

let dpPrevRow = new Int32Array(256);
let dpCurrRow = new Int32Array(256);

function ensureDpBuffers(size: number): void {
  if (dpPrevRow.length >= size) return;
  let nextSize = dpPrevRow.length;
  while (nextSize < size) nextSize *= 2;
  dpPrevRow = new Int32Array(nextSize);
  dpCurrRow = new Int32Array(nextSize);
}

export function normalizeClubTargetText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

function charPinyinSyllables(char: string): ReadonlyArray<string> {
  if (char.charCodeAt(0) < 0x2e80) return [];
  const cached = charSyllableCache.get(char);
  if (cached !== undefined) return cached;
  if (!HAN_CHAR_PATTERN.test(char)) return [];
  const poly = POLYPHONES[char];
  let lo = 0;
  let hi = SYLLABLE_BOUNDARIES.length - 1;
  let match = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cmp = pinyinCollator.compare(char, SYLLABLE_BOUNDARIES[mid]![1]);
    if (cmp >= 0) {
      match = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const primary = match >= 0 ? SYLLABLE_BOUNDARIES[match]![0] : undefined;
  const result = poly
    ? primary && !poly.includes(primary)
      ? [...poly, primary]
      : poly
    : primary
      ? [primary]
      : [];
  if (charSyllableCache.size >= CHAR_CACHE_LIMIT) charSyllableCache.clear();
  charSyllableCache.set(char, result);
  return result;
}

/** 取单个汉字的首选拼音首字母（小写），非汉字返回 null。 */
export function charPinyinInitial(char: string): string | null {
  const syllables = charPinyinSyllables(char);
  const first = syllables[0]?.[0];
  return first ?? null;
}

/** 将中英文混排文本拆成音节/词元序列，每个位置保留多音字候选读音。 */
function toPinyinTokens(text: string): ReadonlyArray<ReadonlyArray<string>> {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens: Array<ReadonlyArray<string>> = [];
  let asciiBuffer = "";
  const flushAscii = () => {
    if (!asciiBuffer) return;
    for (const part of asciiBuffer.match(ASCII_TOKEN_PATTERN) ?? []) {
      tokens.push([part]);
    }
    asciiBuffer = "";
  };
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      asciiBuffer += char;
    } else if (code >= 0x2e80 && HAN_CHAR_PATTERN.test(char)) {
      flushAscii();
      const syllables = charPinyinSyllables(char);
      if (syllables.length > 0) tokens.push(syllables);
    } else {
      flushAscii();
    }
  }
  flushAscii();
  return tokens;
}

function getPreparedCandidateText(raw: string): PreparedCandidateText {
  const cached = preparedTextCache.get(raw);
  if (cached !== undefined) return cached;
  const norm = normalizeClubTargetText(raw);
  const chars = Array.from(norm);
  const charSet = new Set(chars);
  const tokens = toPinyinTokens(raw);
  const primaries = new Array<string>(tokens.length);
  const primaryLengths = new Int32Array(tokens.length);
  const primaryMasks = new Int32Array(tokens.length);
  let pinyin = "";
  let pinyinMask = 0;
  let initials = "";
  for (let i = 0; i < tokens.length; i++) {
    const p = tokens[i]![0]!;
    const mask = asciiLetterMask(p);
    primaries[i] = p;
    primaryLengths[i] = p.length;
    primaryMasks[i] = mask;
    pinyin += p;
    pinyinMask |= mask;
    initials += p[0] ?? "";
  }
  const entry: PreparedCandidateText = {
    norm,
    chars,
    charSet,
    tokens,
    primaries,
    primaryLengths,
    primaryMasks,
    pinyin,
    pinyinMask,
    initials,
  };
  if (preparedTextCache.size >= TEXT_CACHE_LIMIT) preparedTextCache.clear();
  preparedTextCache.set(raw, entry);
  return entry;
}

function tokenMatches(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  for (const left of a) {
    if (b.includes(left)) return true;
  }
  return false;
}

function hasContiguousHomophone(
  queryTokens: ReadonlyArray<ReadonlyArray<string>>,
  candidateTokens: ReadonlyArray<ReadonlyArray<string>>,
): "full" | "subsequence" | null {
  if (queryTokens.length === 0 || queryTokens.length > candidateTokens.length) return null;
  for (let start = 0; start <= candidateTokens.length - queryTokens.length; start++) {
    let matched = true;
    for (let offset = 0; offset < queryTokens.length; offset++) {
      if (!tokenMatches(queryTokens[offset]!, candidateTokens[start + offset]!)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return queryTokens.length === candidateTokens.length ? "full" : "subsequence";
    }
  }
  return null;
}

/** 复用双行 Int32Array 缓冲区并支持上界剪枝的 ASCII Levenshtein 距离（适用于纯拼音串）。 */
function asciiLevenshteinBounded(left: string, right: string, maxDist: number): number {
  const aLen = left.length;
  const bLen = right.length;
  if (Math.abs(aLen - bLen) > maxDist) return maxDist + 1;
  if (aLen === 0) return bLen;
  if (bLen === 0) return aLen;
  ensureDpBuffers(bLen + 1);
  let prev = dpPrevRow;
  let curr = dpCurrRow;
  for (let j = 0; j <= bLen; j++) prev[j] = j;
  for (let i = 1; i <= aLen; i++) {
    const ca = left.charCodeAt(i - 1);
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= bLen; j++) {
      const cost = ca === right.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      const val = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen]!;
}

/** 复用双行 Int32Array 缓冲区并支持上界剪枝的 Unicode 码点 Levenshtein 距离。 */
function codePointLevenshteinBounded(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  maxDist: number,
): number {
  const aLen = a.length;
  const bLen = b.length;
  if (Math.abs(aLen - bLen) > maxDist) return maxDist + 1;
  if (aLen === 0) return bLen;
  if (bLen === 0) return aLen;
  ensureDpBuffers(bLen + 1);
  let prev = dpPrevRow;
  let curr = dpCurrRow;
  for (let j = 0; j <= bLen; j++) prev[j] = j;
  for (let i = 1; i <= aLen; i++) {
    const ca = a[i - 1]!;
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= bLen; j++) {
      const cost = ca === b[j - 1]! ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      const val = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen]!;
}

function asciiSimilarityRatioAtLeast(left: string, right: string, minRatio: number): number {
  const maxLen = Math.max(left.length, right.length);
  if (maxLen === 0) return 0;
  const maxDist = Math.floor(maxLen * (1 - minRatio) + 1e-9);
  if (Math.abs(left.length - right.length) > maxDist) return 0;
  const dist = asciiLevenshteinBounded(left, right, maxDist);
  if (dist > maxDist) return 0;
  return Math.max(0, 1 - dist / maxLen);
}

function bestTokenWindowPinyinSimilarity(
  queryPrimary: string,
  queryMask: number,
  queryTokenCount: number,
  cand: PreparedCandidateText,
  minRatio: number,
): number {
  const candTokenCount = cand.tokens.length;
  if (queryTokenCount === 0 || candTokenCount === 0) return 0;
  let best = 0;
  {
    const maxLen = Math.max(queryPrimary.length, cand.pinyin.length);
    const maxDist = Math.floor(maxLen * (1 - minRatio) + 1e-9);
    if (
      Math.abs(queryPrimary.length - cand.pinyin.length) <= maxDist &&
      popcount32(queryMask & ~cand.pinyinMask) <= maxDist
    ) {
      best = asciiSimilarityRatioAtLeast(queryPrimary, cand.pinyin, minRatio);
    }
  }
  if (queryTokenCount < candTokenCount) {
    const qLen = queryPrimary.length;
    const lengths = cand.primaryLengths;
    const masks = cand.primaryMasks;
    const primaries = cand.primaries;
    let windowLen = 0;
    for (let i = 0; i < queryTokenCount; i++) windowLen += lengths[i]!;
    for (let start = 0; start <= candTokenCount - queryTokenCount; start++) {
      if (start > 0) {
        windowLen += lengths[start + queryTokenCount - 1]! - lengths[start - 1]!;
      }
      const threshold = best > minRatio ? best : minRatio;
      const maxLen = qLen > windowLen ? qLen : windowLen;
      const maxDist = Math.floor(maxLen * (1 - threshold) + 1e-9);
      if (Math.abs(qLen - windowLen) > maxDist) continue;
      // 精确下界剪枝：窗口缺少的不同字母数必 <= 编辑距离，绝不丢弃任何有效匹配。
      let windowMask = 0;
      for (let k = start; k < start + queryTokenCount; k++) windowMask |= masks[k]!;
      if (popcount32(queryMask & ~windowMask) > maxDist) continue;
      let slice = "";
      for (let k = start; k < start + queryTokenCount; k++) slice += primaries[k]!;
      const ratio = asciiSimilarityRatioAtLeast(queryPrimary, slice, threshold);
      if (ratio > best) best = ratio;
    }
  }
  return best;
}

export type ClubSuggestionMatchReason = "substring" | "homophone" | "pinyin" | "similar";

export interface ClubSuggestionScore {
  readonly score: number;
  readonly matchReason: ClubSuggestionMatchReason;
}

export interface PreparedClubQuery {
  readonly raw: string;
  readonly normQuery: string;
  readonly queryChars: ReadonlyArray<string>;
  readonly queryTokens: ReadonlyArray<ReadonlyArray<string>>;
  readonly queryPinyin: string;
  readonly queryPinyinMask: number;
  readonly queryHasHan: boolean;
}

/** 预编译查询词的标准化文本与拼音词元，供多候选循环复用。 */
export function prepareClubQuery(query: string): PreparedClubQuery {
  const normQuery = normalizeClubTargetText(query);
  const queryTokens = normQuery.length === 0 ? [] : toPinyinTokens(query);
  const queryPinyin = queryTokens.map((t) => t[0]!).join("");
  return {
    raw: query,
    normQuery,
    queryChars: Array.from(normQuery),
    queryTokens,
    queryPinyin,
    queryPinyinMask: asciiLetterMask(queryPinyin),
    queryHasHan: HAN_CHAR_PATTERN.test(query),
  };
}

/** 使用预编译查询词计算候选项相似度，避免在候选循环内重复解析查询词。 */
export function scoreClubCandidatePrepared(
  prepared: PreparedClubQuery,
  primaryText: string,
  secondaryTexts: ReadonlyArray<string | undefined> = [],
): ClubSuggestionScore | null {
  const { normQuery, queryChars, queryTokens, queryPinyin, queryPinyinMask, queryHasHan } =
    prepared;
  if (normQuery.length === 0) return null;

  let best: ClubSuggestionScore | null = null;
  const consider = (candidate: ClubSuggestionScore) => {
    if (best === null || candidate.score > best.score) best = candidate;
  };

  const evaluateText = (raw: string, secondaryPenalty: number) => {
    const cand = getPreparedCandidateText(raw);
    const normCand = cand.norm;
    if (normCand.length === 0) return;
    const lengthPenalty = Math.min(30, Math.abs(normCand.length - normQuery.length));

    if (normCand.includes(normQuery) || normQuery.includes(normCand)) {
      consider({
        score: 900 - secondaryPenalty - lengthPenalty,
        matchReason: "substring",
      });
      return;
    }

    const homophone = hasContiguousHomophone(queryTokens, cand.tokens);
    if (homophone === "full") {
      consider({ score: 820 - secondaryPenalty, matchReason: "homophone" });
      return;
    }
    if (homophone === "subsequence") {
      consider({
        score: 780 - secondaryPenalty - Math.min(20, cand.tokens.length - queryTokens.length),
        matchReason: "homophone",
      });
      return;
    }

    if (!queryHasHan && normQuery.length >= 2) {
      if (cand.pinyin === normQuery || cand.initials === normQuery) {
        consider({ score: 740 - secondaryPenalty, matchReason: "pinyin" });
        return;
      }
      if (cand.pinyin.includes(normQuery) || cand.initials.includes(normQuery)) {
        consider({ score: 690 - secondaryPenalty - lengthPenalty, matchReason: "pinyin" });
        return;
      }
    }

    // 仅当拼音相似分（最高 700 - secondaryPenalty）仍有机会刷新当前最优分时才运行滑窗 DP。
    const maxPinyinScore = 700 - secondaryPenalty;
    if (
      queryPinyin.length >= 2 &&
      cand.pinyin.length >= 2 &&
      (best === null || maxPinyinScore > best.score)
    ) {
      const minNeededRatio =
        best === null ? 0.6 : Math.max(0.6, (best.score + secondaryPenalty - 500) / 200);
      if (minNeededRatio <= 1) {
        const pySim = bestTokenWindowPinyinSimilarity(
          queryPinyin,
          queryPinyinMask,
          queryTokens.length,
          cand,
          minNeededRatio,
        );
        if (pySim >= 0.6) {
          consider({
            score: Math.round(500 + pySim * 200) - secondaryPenalty,
            matchReason: "pinyin",
          });
        }
      }
    }

    // 字符编辑距离与重合度（最高 500 - secondaryPenalty）：若已有更高分直接跳过。
    const maxSimilarScore = 500 - secondaryPenalty;
    if (best !== null && maxSimilarScore <= best.score) return;

    const candChars = cand.chars;
    const maxCharLen = Math.max(queryChars.length, candChars.length);
    const minCharRatio =
      best === null ? 0.45 : Math.max(0.45, (best.score + secondaryPenalty - 300) / 200);
    let charSim = 0;
    if (maxCharLen > 0 && minCharRatio <= 1) {
      const maxDist = Math.floor(maxCharLen * (1 - minCharRatio) + 1e-9);
      if (Math.abs(queryChars.length - candChars.length) <= maxDist) {
        const dist = codePointLevenshteinBounded(queryChars, candChars, maxDist);
        if (dist <= maxDist) charSim = Math.max(0, 1 - dist / maxCharLen);
      }
    }
    const candSet = cand.charSet;
    let shared = 0;
    for (let i = 0; i < queryChars.length; i++) {
      if (candSet.has(queryChars[i]!)) shared++;
    }
    const overlap = queryChars.length > 0 ? shared / queryChars.length : 0;
    const combinedChar = Math.max(charSim, overlap * 0.85);
    if (combinedChar >= 0.45) {
      consider({
        score: Math.round(300 + combinedChar * 200) - secondaryPenalty,
        matchReason: "similar",
      });
    }
  };

  evaluateText(primaryText, 0);
  for (let i = 0; i < secondaryTexts.length; i++) {
    const raw = secondaryTexts[i];
    if (raw && raw.trim().length > 0) {
      evaluateText(raw, 15);
    }
  }

  return best;
}

/** 计算候选项与查询词的相似度；同音拼音优先，其次拼音近似/首字母，最后字符编辑距离。 */
export function scoreClubCandidate(
  query: string,
  primaryText: string,
  secondaryTexts: ReadonlyArray<string | undefined> = [],
): ClubSuggestionScore | null {
  return scoreClubCandidatePrepared(prepareClubQuery(query), primaryText, secondaryTexts);
}

/** Space-separated full spellings and initials. Only expand surname readings, not all combinations. */
export function clubDirectoryPinyin(name: string): string {
  if (!HAN_CHAR_PATTERN.test(name)) return "";
  const tokens = toPinyinTokens(name);
  const first = tokens[0];
  if (!first) return "";
  const rest = tokens.slice(1).map((token) => token[0]!);
  const suffix = rest.join("");
  const initials = rest.map((part) => part[0]).join("");
  return first.flatMap((syllable) => [syllable + suffix, syllable[0] + initials]).join(" ");
}

export function clubDirectoryPinyinQuery(query: string) {
  const key = normalizeClubTargetText(query);
  if (!/^[a-z]{2,128}$/.test(key)) return null;
  const edits = key.length < 5 ? 0 : key.length < 8 ? 1 : 2;
  const fuzzy = (pinyin: string) =>
    edits > 0 && pinyin[0] === key[0] && asciiLevenshteinBounded(key, pinyin, edits) <= edits;
  return { key, edits, fuzzy };
}
