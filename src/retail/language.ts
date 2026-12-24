/**
 * Which of the three languages to answer in. Only clear words count, so a
 * message like "KUR-101 price?" has no language of its own and the customer's
 * earlier messages decide.
 */
export type Lang = 'en' | 'hinglish' | 'tanglish';

export const isLang = (value: string): value is Lang =>
  value === 'en' || value === 'hinglish' || value === 'tanglish';

const WORDS: Record<Lang, ReadonlySet<string>> = {
  hinglish: new Set(
    (
      'hai hain kya kitna kitne kitni ka ki ke chahiye nahi nahin karo kijiye karna thoda kam bhaiya bhai didi ' +
      'wala wali wale mujhe muje batao bataiye kaunsa konsa kaun milega milegi kaise kab kahan bhejo dikhao aur haan ' +
      'ji abhi tak mera meri mere iska iski isme yeh ye woh wo lena hoga toh bhi aaj kal accha acha theek thik ' +
      'namaste shukriya dhanyavaad sochke batati batata bahut mehnga sasta rang kapda de dedo dijiye dena'
    ).split(' '),
  ),
  tanglish: new Set(
    (
      'iruka irukka iruku irukku irukuma irukum venum venam vendam enna evlo evalo evvalavu andha indha antha intha ' +
      'akka anna pa ma panna pannunga pannanum pannalama illa illaya sollunga anupunga anuppunga eppo epdi eppadi ' +
      'kulla varum varuma ungal unga enaku enakku kadai pogumaa poguma kidaikuma kidaikkuma kammi korachu nalla ' +
      'vanakkam nandri aaguma aagum aguma edhu ethu engal enga kaattunga kattunga romba vilai podunga correct-ah ah la ku'
    ).split(' '),
  ),
  en: new Set(
    (
      'the is are was what which how much do does did you your can could would will have has had this that these it ' +
      'i we my me please want need show tell about in of for and or not there any when where'
    ).split(' '),
  ),
};

/** Null when the message gives no clue. */
export function languageOf(text: string): Lang | null {
  if (/[ऀ-ॿ]/.test(text)) return 'hinglish';
  if (/[஀-௿]/.test(text)) return 'tanglish';
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const score = (lang: Lang) => words.filter((word) => WORDS[lang].has(word)).length;
  const hinglish = score('hinglish');
  const tanglish = score('tanglish');
  // People mix English into both, hardly ever the other way round.
  if (hinglish || tanglish) return tanglish > hinglish ? 'tanglish' : 'hinglish';
  return score('en') ? 'en' : null;
}

/** The newest message that has a language wins; English when none has. */
export function replyLanguage(text: string, earlier: string[] = []): Lang {
  for (const candidate of [text, ...[...earlier].reverse()]) {
    const lang = languageOf(candidate);
    if (lang) return lang;
  }
  return 'en';
}
