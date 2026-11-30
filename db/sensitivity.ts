/**
 * sensitivity.ts — the sensitivity patterns and tiers `db/backfill-metadata.ts`
 * writes, and the hold-back `db/weekly-digest.ts` and `db/lint-sweep.ts`'s Tier 3
 * keep a row from a model by (SMD-3318).
 *
 * The patterns began as `recipes/thought-enrichment/sensitivity-patterns.json`'s,
 * copied when the recipe's backfill-sensitivity.mjs moved to `db/`, and were
 * widened when weekly-digest came to rely on them (review passes 3 and 4): a password
 * after `_`, in JSON or as `passwd`/`pwd`, provider keys with a hyphenated
 * prefix (`sk-proj-`, `sk-ant-`) and GitHub, AWS, Slack and Google shapes, an
 * SSN written with spaces, dots or dashes; and `financial_amount`, which
 * backtracked quadratically over a long run of digits and never matched a
 * `$` after a space, reads `$` and three digits; a password named in prose
 * (`password for gmail:`, `**Password**:`, `wifi pass:`, `pw:`, a table cell)
 * with a value carrying a digit or a symbol; a bare `token:` or `secret:`; an
 * Amex number; GitLab and Telegram tokens; and the session-capture hook's own
 * table (SECRET_SHAPES, below). The text is read NFKC-folded (fullwidth digits
 * and colons as ASCII) with zero-width, bidirectional and filler characters
 * dropped, so none hides a word. Review pass 5 measured the other way, over
 * 8,115 ordinary notes, and narrowed the rules that held too much, since a
 * backfill never lowers a tier it wrote: an SSN is dashed, or named (`SSN`,
 * `TIN`, `tax id`) when written bare or spaced; a passport number follows the
 * word; a password's value is no placeholder (`[…]`, `<…>`, `${…}`, `***`,
 * `xxx`), no stopword (`the`, `derived`, `required`) and no ticket id, and a
 * bare `pass:` or `pw:` takes six characters with a digit or a symbol (so
 * "review pass 2:" and "tests pass: 1432 passed" stay standard); a PIN is
 * four to eight digits; a card number keeps one separator throughout; a
 * `token:` is no placeholder; and a diagnosis is a verb ("was diagnosed",
 * "diagnosed with"), not the word. A denylist still misses what it does not
 * name (a homoglyph, digits of another script, a secret in prose without a
 * digit or a symbol): it narrows what leaves the box, it does not prove
 * nothing does.
 * Each entry is [source, flags, label]; none is global, so a test keeps no
 * state between thoughts.
 *
 * A tier's rank: absent, empty and `standard` (any case, any surrounding
 * white space) 0, `personal` 1, `restricted` 2; anything else (a number,
 * `secret`) is no tier this ranks, and a writer leaves it.
 */

import type { SQL } from "bun";
import { createHash } from "node:crypto";

export const PATTERNS: { readonly restricted: readonly (readonly [string, string, string])[]; readonly personal: readonly (readonly [string, string, string])[] } = {
  restricted: [
    [String.raw`\b\d{3}[-‐-―]\d{2}[-‐-―]\d{4}\b`, "", "ssn_pattern"],
    [String.raw`\b(?:ssn|ss#|social security(?: number| no\.?)?|i?tin|tax ?id)\b[^\n\d]{0,20}\b\d{3}[-\s.‐-―]?\d{2}[-\s.‐-―]?\d{4}\b`, "i", "ssn_pattern"],
    [String.raw`\b(?:[Pp]assport|PASSPORT)\b[^\n]{0,30}?\b[A-Z]{1,2}\d{6,9}\b`, "", "passport_pattern"],
    [String.raw`\b\d{8,17}\b[^\n]{0,80}\b(account|routing|iban)\b`, "i", "bank_account"],
    [String.raw`\b(account|routing)\b[^\n]{0,80}\b\d{8,17}\b`, "i", "bank_account"],
    [String.raw`\b(sk-|pk_live_|sk_live_|ghp_|gho_|AKIA)[A-Za-z0-9]{10,}`, "i", "api_key"],
    [String.raw`\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}`, "i", "api_key"],
    [String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})`, "", "api_key"],
    [String.raw`(?<![A-Za-z0-9])(?:pass(?:word|wd|phrase)|pwd)["']?\s*[:=]\s*["'\`]?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?!(?:the|a|an|see|none|n\/a|never|not|no|is|in|it|its|set|from|derived|required|optional|same|empty|blank|redacted|hidden|masked|unchanged|stored|kept|prompt|prompted|asked|given|use|unset|null|true|false|off|on|yes)\b)[^\s"'\`]{3,}`, "i", "password_value"],
    [String.raw`\b(?:pass(?:word|wd|phrase|code)|pwd|passwort|contrase[nñ]a|mot de passe|wachtwoord|senha)\b[^\n:=|\`]{0,30}?(?:[:=|]|\b(?:is|was)\b)[\s*"'\`|]*(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?![A-Z]{2,}-\d+\b)(?=[^\s"'\`*|]*[\d!@#$%^&*])[^\s"'\`*|]{4,}`, "i", "password_value"],
    [String.raw`(?<![\d.,-])\b\d{4}([\s-]?)\d{4}\1\d{4}\1\d{4}\b(?![-.]\d)`, "", "credit_card"],
    [String.raw`(?<![\d.,-])\b3[47]\d{2}([\s-]?)\d{6}\1\d{5}\b(?![-.]\d)`, "", "credit_card"],
    [String.raw`(?<![A-Za-z0-9])(?:pass|pw)\**\s*[:=]\s*\**["'\`]?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?![A-Z]{2,}-\d+\b)(?=[^\s"'\`*|]*[\d!@#$%^&*])[^\s"'\`*|]{6,}`, "i", "password_value"],
    [String.raw`(?<![A-Za-z0-9])pin\b[^\n:=|\d]{0,20}?(?:[:=]|\b(?:is|was)\b)[\s*"'\`]*\d{4,8}(?![\d.,:/-])`, "i", "password_value"],
    [String.raw`\b(?:token|secret|client[_ -]?secret|api[_ -]?key)\b["']?\s*[:=]\s*["']?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?=[^\s"']*\d)[^\s"']{12,}`, "i", "api_key"],
    [String.raw`\bglpat-[A-Za-z0-9_-]{20,}`, "", "api_key"],
    [String.raw`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`, "", "api_key"],
  ],
  personal: [
    [String.raw`\b\d+\s*mg\b(?!\s*\/\s*(dL|kg|L|ml))`, "i", "medication_dosage"],
    [String.raw`\b(pregabalin|metoprolol|losartan|lisinopril|aspirin|atorvastatin|sertraline|metformin|gabapentin|prednisone|insulin|warfarin)\b`, "i", "drug_name"],
    [String.raw`\b(glucose|a1c|cholesterol|blood pressure|bp|hrv|bmi)\b[^\n]{0,80}\b\d+`, "i", "health_measurement"],
    [String.raw`\b(?:(?:was|been|got|am|is|were|being)\s+diagnosed|diagnosed\s+with|prediabetic|diabetic|arrhythmia|ablation)\b`, "i", "medical_condition"],
    [String.raw`\b(salary|income|net worth|401k|ira|portfolio)\b[^\n]{0,80}\b\$?\d`, "i", "financial_detail"],
    [String.raw`\$\d{3,}`, "i", "financial_amount"],
  ],
};
/**
 * The BIP-39 English word list (SMD-4592): its 2,048 words, as published (bitcoin/bips, bip-0039/english.txt, sha256
 * 2f5eed53… one word a line), joined by `|`, an index each by its place. Joined so, with no letter-free gap of white
 * space or punctuation alone between two words, the list is never itself a run `mnemonicSpans` reads: not in this
 * file, a diff of it, or a thought quoting it.
 */
export const BIP39 = `abandon|ability|able|about|above|absent|absorb|abstract|absurd|abuse|access|accident|account|accuse|
achieve|acid|acoustic|acquire|across|act|action|actor|actress|actual|adapt|add|addict|address|adjust|admit|adult|
advance|advice|aerobic|affair|afford|afraid|again|age|agent|agree|ahead|aim|air|airport|aisle|alarm|album|alcohol|
alert|alien|all|alley|allow|almost|alone|alpha|already|also|alter|always|amateur|amazing|among|amount|amused|analyst|
anchor|ancient|anger|angle|angry|animal|ankle|announce|annual|another|answer|antenna|antique|anxiety|any|apart|
apology|appear|apple|approve|april|arch|arctic|area|arena|argue|arm|armed|armor|army|around|arrange|arrest|arrive|
arrow|art|artefact|artist|artwork|ask|aspect|assault|asset|assist|assume|asthma|athlete|atom|attack|attend|attitude|
attract|auction|audit|august|aunt|author|auto|autumn|average|avocado|avoid|awake|aware|away|awesome|awful|awkward|
axis|baby|bachelor|bacon|badge|bag|balance|balcony|ball|bamboo|banana|banner|bar|barely|bargain|barrel|base|basic|
basket|battle|beach|bean|beauty|because|become|beef|before|begin|behave|behind|believe|below|belt|bench|benefit|best|
betray|better|between|beyond|bicycle|bid|bike|bind|biology|bird|birth|bitter|black|blade|blame|blanket|blast|bleak|
bless|blind|blood|blossom|blouse|blue|blur|blush|board|boat|body|boil|bomb|bone|bonus|book|boost|border|boring|borrow|
boss|bottom|bounce|box|boy|bracket|brain|brand|brass|brave|bread|breeze|brick|bridge|brief|bright|bring|brisk|
broccoli|broken|bronze|broom|brother|brown|brush|bubble|buddy|budget|buffalo|build|bulb|bulk|bullet|bundle|bunker|
burden|burger|burst|bus|business|busy|butter|buyer|buzz|cabbage|cabin|cable|cactus|cage|cake|call|calm|camera|camp|
can|canal|cancel|candy|cannon|canoe|canvas|canyon|capable|capital|captain|car|carbon|card|cargo|carpet|carry|cart|
case|cash|casino|castle|casual|cat|catalog|catch|category|cattle|caught|cause|caution|cave|ceiling|celery|cement|
census|century|cereal|certain|chair|chalk|champion|change|chaos|chapter|charge|chase|chat|cheap|check|cheese|chef|
cherry|chest|chicken|chief|child|chimney|choice|choose|chronic|chuckle|chunk|churn|cigar|cinnamon|circle|citizen|city|
civil|claim|clap|clarify|claw|clay|clean|clerk|clever|click|client|cliff|climb|clinic|clip|clock|clog|close|cloth|
cloud|clown|club|clump|cluster|clutch|coach|coast|coconut|code|coffee|coil|coin|collect|color|column|combine|come|
comfort|comic|common|company|concert|conduct|confirm|congress|connect|consider|control|convince|cook|cool|copper|copy|
coral|core|corn|correct|cost|cotton|couch|country|couple|course|cousin|cover|coyote|crack|cradle|craft|cram|crane|
crash|crater|crawl|crazy|cream|credit|creek|crew|cricket|crime|crisp|critic|crop|cross|crouch|crowd|crucial|cruel|
cruise|crumble|crunch|crush|cry|crystal|cube|culture|cup|cupboard|curious|current|curtain|curve|cushion|custom|cute|
cycle|dad|damage|damp|dance|danger|daring|dash|daughter|dawn|day|deal|debate|debris|decade|december|decide|decline|
decorate|decrease|deer|defense|define|defy|degree|delay|deliver|demand|demise|denial|dentist|deny|depart|depend|
deposit|depth|deputy|derive|describe|desert|design|desk|despair|destroy|detail|detect|develop|device|devote|diagram|
dial|diamond|diary|dice|diesel|diet|differ|digital|dignity|dilemma|dinner|dinosaur|direct|dirt|disagree|discover|
disease|dish|dismiss|disorder|display|distance|divert|divide|divorce|dizzy|doctor|document|dog|doll|dolphin|domain|
donate|donkey|donor|door|dose|double|dove|draft|dragon|drama|drastic|draw|dream|dress|drift|drill|drink|drip|drive|
drop|drum|dry|duck|dumb|dune|during|dust|dutch|duty|dwarf|dynamic|eager|eagle|early|earn|earth|easily|east|easy|echo|
ecology|economy|edge|edit|educate|effort|egg|eight|either|elbow|elder|electric|elegant|element|elephant|elevator|
elite|else|embark|embody|embrace|emerge|emotion|employ|empower|empty|enable|enact|end|endless|endorse|enemy|energy|
enforce|engage|engine|enhance|enjoy|enlist|enough|enrich|enroll|ensure|enter|entire|entry|envelope|episode|equal|
equip|era|erase|erode|erosion|error|erupt|escape|essay|essence|estate|eternal|ethics|evidence|evil|evoke|evolve|exact|
example|excess|exchange|excite|exclude|excuse|execute|exercise|exhaust|exhibit|exile|exist|exit|exotic|expand|expect|
expire|explain|expose|express|extend|extra|eye|eyebrow|fabric|face|faculty|fade|faint|faith|fall|false|fame|family|
famous|fan|fancy|fantasy|farm|fashion|fat|fatal|father|fatigue|fault|favorite|feature|february|federal|fee|feed|feel|
female|fence|festival|fetch|fever|few|fiber|fiction|field|figure|file|film|filter|final|find|fine|finger|finish|fire|
firm|first|fiscal|fish|fit|fitness|fix|flag|flame|flash|flat|flavor|flee|flight|flip|float|flock|floor|flower|fluid|
flush|fly|foam|focus|fog|foil|fold|follow|food|foot|force|forest|forget|fork|fortune|forum|forward|fossil|foster|
found|fox|fragile|frame|frequent|fresh|friend|fringe|frog|front|frost|frown|frozen|fruit|fuel|fun|funny|furnace|fury|
future|gadget|gain|galaxy|gallery|game|gap|garage|garbage|garden|garlic|garment|gas|gasp|gate|gather|gauge|gaze|
general|genius|genre|gentle|genuine|gesture|ghost|giant|gift|giggle|ginger|giraffe|girl|give|glad|glance|glare|glass|
glide|glimpse|globe|gloom|glory|glove|glow|glue|goat|goddess|gold|good|goose|gorilla|gospel|gossip|govern|gown|grab|
grace|grain|grant|grape|grass|gravity|great|green|grid|grief|grit|grocery|group|grow|grunt|guard|guess|guide|guilt|
guitar|gun|gym|habit|hair|half|hammer|hamster|hand|happy|harbor|hard|harsh|harvest|hat|have|hawk|hazard|head|health|
heart|heavy|hedgehog|height|hello|helmet|help|hen|hero|hidden|high|hill|hint|hip|hire|history|hobby|hockey|hold|hole|
holiday|hollow|home|honey|hood|hope|horn|horror|horse|hospital|host|hotel|hour|hover|hub|huge|human|humble|humor|
hundred|hungry|hunt|hurdle|hurry|hurt|husband|hybrid|ice|icon|idea|identify|idle|ignore|ill|illegal|illness|image|
imitate|immense|immune|impact|impose|improve|impulse|inch|include|income|increase|index|indicate|indoor|industry|
infant|inflict|inform|inhale|inherit|initial|inject|injury|inmate|inner|innocent|input|inquiry|insane|insect|inside|
inspire|install|intact|interest|into|invest|invite|involve|iron|island|isolate|issue|item|ivory|jacket|jaguar|jar|
jazz|jealous|jeans|jelly|jewel|job|join|joke|journey|joy|judge|juice|jump|jungle|junior|junk|just|kangaroo|keen|keep|
ketchup|key|kick|kid|kidney|kind|kingdom|kiss|kit|kitchen|kite|kitten|kiwi|knee|knife|knock|know|lab|label|labor|
ladder|lady|lake|lamp|language|laptop|large|later|latin|laugh|laundry|lava|law|lawn|lawsuit|layer|lazy|leader|leaf|
learn|leave|lecture|left|leg|legal|legend|leisure|lemon|lend|length|lens|leopard|lesson|letter|level|liar|liberty|
library|license|life|lift|light|like|limb|limit|link|lion|liquid|list|little|live|lizard|load|loan|lobster|local|lock|
logic|lonely|long|loop|lottery|loud|lounge|love|loyal|lucky|luggage|lumber|lunar|lunch|luxury|lyrics|machine|mad|
magic|magnet|maid|mail|main|major|make|mammal|man|manage|mandate|mango|mansion|manual|maple|marble|march|margin|
marine|market|marriage|mask|mass|master|match|material|math|matrix|matter|maximum|maze|meadow|mean|measure|meat|
mechanic|medal|media|melody|melt|member|memory|mention|menu|mercy|merge|merit|merry|mesh|message|metal|method|middle|
midnight|milk|million|mimic|mind|minimum|minor|minute|miracle|mirror|misery|miss|mistake|mix|mixed|mixture|mobile|
model|modify|mom|moment|monitor|monkey|monster|month|moon|moral|more|morning|mosquito|mother|motion|motor|mountain|
mouse|move|movie|much|muffin|mule|multiply|muscle|museum|mushroom|music|must|mutual|myself|mystery|myth|naive|name|
napkin|narrow|nasty|nation|nature|near|neck|need|negative|neglect|neither|nephew|nerve|nest|net|network|neutral|never|
news|next|nice|night|noble|noise|nominee|noodle|normal|north|nose|notable|note|nothing|notice|novel|now|nuclear|
number|nurse|nut|oak|obey|object|oblige|obscure|observe|obtain|obvious|occur|ocean|october|odor|off|offer|office|
often|oil|okay|old|olive|olympic|omit|once|one|onion|online|only|open|opera|opinion|oppose|option|orange|orbit|
orchard|order|ordinary|organ|orient|original|orphan|ostrich|other|outdoor|outer|output|outside|oval|oven|over|own|
owner|oxygen|oyster|ozone|pact|paddle|page|pair|palace|palm|panda|panel|panic|panther|paper|parade|parent|park|parrot|
party|pass|patch|path|patient|patrol|pattern|pause|pave|payment|peace|peanut|pear|peasant|pelican|pen|penalty|pencil|
people|pepper|perfect|permit|person|pet|phone|photo|phrase|physical|piano|picnic|picture|piece|pig|pigeon|pill|pilot|
pink|pioneer|pipe|pistol|pitch|pizza|place|planet|plastic|plate|play|please|pledge|pluck|plug|plunge|poem|poet|point|
polar|pole|police|pond|pony|pool|popular|portion|position|possible|post|potato|pottery|poverty|powder|power|practice|
praise|predict|prefer|prepare|present|pretty|prevent|price|pride|primary|print|priority|prison|private|prize|problem|
process|produce|profit|program|project|promote|proof|property|prosper|protect|proud|provide|public|pudding|pull|pulp|
pulse|pumpkin|punch|pupil|puppy|purchase|purity|purpose|purse|push|put|puzzle|pyramid|quality|quantum|quarter|
question|quick|quit|quiz|quote|rabbit|raccoon|race|rack|radar|radio|rail|rain|raise|rally|ramp|ranch|random|range|
rapid|rare|rate|rather|raven|raw|razor|ready|real|reason|rebel|rebuild|recall|receive|recipe|record|recycle|reduce|
reflect|reform|refuse|region|regret|regular|reject|relax|release|relief|rely|remain|remember|remind|remove|render|
renew|rent|reopen|repair|repeat|replace|report|require|rescue|resemble|resist|resource|response|result|retire|retreat|
return|reunion|reveal|review|reward|rhythm|rib|ribbon|rice|rich|ride|ridge|rifle|right|rigid|ring|riot|ripple|risk|
ritual|rival|river|road|roast|robot|robust|rocket|romance|roof|rookie|room|rose|rotate|rough|round|route|royal|rubber|
rude|rug|rule|run|runway|rural|sad|saddle|sadness|safe|sail|salad|salmon|salon|salt|salute|same|sample|sand|satisfy|
satoshi|sauce|sausage|save|say|scale|scan|scare|scatter|scene|scheme|school|science|scissors|scorpion|scout|scrap|
screen|script|scrub|sea|search|season|seat|second|secret|section|security|seed|seek|segment|select|sell|seminar|
senior|sense|sentence|series|service|session|settle|setup|seven|shadow|shaft|shallow|share|shed|shell|sheriff|shield|
shift|shine|ship|shiver|shock|shoe|shoot|shop|short|shoulder|shove|shrimp|shrug|shuffle|shy|sibling|sick|side|siege|
sight|sign|silent|silk|silly|silver|similar|simple|since|sing|siren|sister|situate|six|size|skate|sketch|ski|skill|
skin|skirt|skull|slab|slam|sleep|slender|slice|slide|slight|slim|slogan|slot|slow|slush|small|smart|smile|smoke|
smooth|snack|snake|snap|sniff|snow|soap|soccer|social|sock|soda|soft|solar|soldier|solid|solution|solve|someone|song|
soon|sorry|sort|soul|sound|soup|source|south|space|spare|spatial|spawn|speak|special|speed|spell|spend|sphere|spice|
spider|spike|spin|spirit|split|spoil|sponsor|spoon|sport|spot|spray|spread|spring|spy|square|squeeze|squirrel|stable|
stadium|staff|stage|stairs|stamp|stand|start|state|stay|steak|steel|stem|step|stereo|stick|still|sting|stock|stomach|
stone|stool|story|stove|strategy|street|strike|strong|struggle|student|stuff|stumble|style|subject|submit|subway|
success|such|sudden|suffer|sugar|suggest|suit|summer|sun|sunny|sunset|super|supply|supreme|sure|surface|surge|
surprise|surround|survey|suspect|sustain|swallow|swamp|swap|swarm|swear|sweet|swift|swim|swing|switch|sword|symbol|
symptom|syrup|system|table|tackle|tag|tail|talent|talk|tank|tape|target|task|taste|tattoo|taxi|teach|team|tell|ten|
tenant|tennis|tent|term|test|text|thank|that|theme|then|theory|there|they|thing|this|thought|three|thrive|throw|thumb|
thunder|ticket|tide|tiger|tilt|timber|time|tiny|tip|tired|tissue|title|toast|tobacco|today|toddler|toe|together|
toilet|token|tomato|tomorrow|tone|tongue|tonight|tool|tooth|top|topic|topple|torch|tornado|tortoise|toss|total|
tourist|toward|tower|town|toy|track|trade|traffic|tragic|train|transfer|trap|trash|travel|tray|treat|tree|trend|trial|
tribe|trick|trigger|trim|trip|trophy|trouble|truck|true|truly|trumpet|trust|truth|try|tube|tuition|tumble|tuna|tunnel|
turkey|turn|turtle|twelve|twenty|twice|twin|twist|two|type|typical|ugly|umbrella|unable|unaware|uncle|uncover|under|
undo|unfair|unfold|unhappy|uniform|unique|unit|universe|unknown|unlock|until|unusual|unveil|update|upgrade|uphold|
upon|upper|upset|urban|urge|usage|use|used|useful|useless|usual|utility|vacant|vacuum|vague|valid|valley|valve|van|
vanish|vapor|various|vast|vault|vehicle|velvet|vendor|venture|venue|verb|verify|version|very|vessel|veteran|viable|
vibrant|vicious|victory|video|view|village|vintage|violin|virtual|virus|visa|visit|visual|vital|vivid|vocal|voice|
void|volcano|volume|vote|voyage|wage|wagon|wait|walk|wall|walnut|want|warfare|warm|warrior|wash|wasp|waste|water|wave|
way|wealth|weapon|wear|weasel|weather|web|wedding|weekend|weird|welcome|west|wet|whale|what|wheat|wheel|when|where|
whip|whisper|wide|width|wife|wild|will|win|window|wine|wing|wink|winner|winter|wire|wisdom|wise|wish|witness|wolf|
woman|wonder|wood|wool|word|work|world|worry|worth|wrap|wreck|wrestle|wrist|write|wrong|yard|year|yellow|you|young|
youth|zebra|zero|zone|zoo`.replace(/\s+/g, "");

/**
 * `recipes/session-capture-hook/lib/secrets.mjs`'s SECRET_PATTERNS, copied
 * whole (2026-11-17, review pass 4): the provider keys, credential and
 * password assignments, URLs that carry a password or a `?key=`, bearer
 * tokens, private-key blocks, work-claim tokens, hex keys of 64, 96 or 128
 * digits and Nostr secret keys the brain's own session capture refuses; a
 * BIP-39 mnemonic is the hook's code, `mnemonicSpans`, copied below. Copied, not imported: the hook is pasted into a
 * user's own settings, and `db/` code ships without it. Each is restricted,
 * its name the label. Keep the two in step when either changes:
 * `db/test-live.ts` [51] compares this table with the hook's text. The
 * comments are the hook's and describe it there: here the `d` flag is dropped
 * (a test needs no indices), the hex-key rules read the text with its URLs
 * blanked as the hook's URL_BLIND does (below), and the hook's entropy rule is
 * not copied (review pass 5: it reads any 32-character mixed run, ids and
 * hashes included, and a backfill would make each hit permanent).
 */
export const SECRET_SHAPES: readonly (readonly [string, RegExp])[] = [
  ["anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["openai key", /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/], // not an anthropic key, which the rule above names — a marker naming both would say what was not there (SMD-2127)
  ["aws access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/],
  ["slack token", /\bxox[aboprs]-[A-Za-z0-9-]{10,}/],
  ["google api key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/],
  ["sendgrid key", /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/],
  ["linear key", /\blin_api_[A-Za-z0-9]{20,}/],
  ["hugging face token", /\bhf_[A-Za-z0-9]{30,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,}){2,4}/], // three segments, or a JWE's five — the tail went out with three (third review pass)
  // The whole block when its footer is there, so a redaction takes the body
  // with the header (SMD-2127); the header alone is still a hit.
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)?/], // PGP's armor says BLOCK (third review pass)
  // A rule with a `v` group names the VALUE as the span a redaction takes and
  // the offset a refusal prints — `LINEAR_API_KEY=[redacted:…]` keeps the name;
  // the `d` flag records the group's indices (SMD-2127). A value that begins
  // with `[` is a placeholder — `[YOUR_API_KEY]`, `[redacted]`, this script's
  // own marker — not a value: the marker must not be a hit on the second scan.
  ["url with a password", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:(?<v>(?!\[)[^\s/]{4,})@/di],
  ["slack webhook url", /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/],
  // The connector form SETUP.md documents, `…/mcp?key=<raw key>` (and the root's `…/?key=` clients
  // set up before the proxy still hold), on any path: URLs are blanked
  // before the hex rule runs, so this one reads the full text (fourth review pass).
  ["access key in a URL", /[?&](?:key|api[_-]?key|access[_-]?token|token|secret|sig|signature|x-amz-signature)=(?<v>[A-Za-z0-9._~%+/=-]{16,})/di],
  ["bearer token", /\b[Bb]earer\s+(?<v>[A-Za-z0-9._~+/=-]{20,})/d],
  // A credential ASSIGNED: `x-brain-key: <hex>`, `MCP_ACCESS_KEY=…`, `api_key = "…"`. Not DATABASE_URL:
  // a URL without a password is an address, and one with is caught above.
  // Not MCP_ACCESS_KEYS (plural): that value holds name:scope:DIGEST records by construction (keygen.ts), and a session quoting deploy/.env's line is not leaking a key (third review pass).
  // The name may carry an env-var prefix (`AWS_SECRET_ACCESS_KEY=`, `MY_API_KEY=`,
  // `SECRET_KEY_BASE=`, `GITHUB_TOKEN=`): `\b` never sits between `_` and a
  // letter, so a rule that began at the word let every prefixed spelling by
  // (eleventh review pass). Bare `token` needs a prefix — "a token of appreciation".
  // The VALUE must be a value: `${VAR}`, `$VAR`, `<placeholder>`, `process.env.X`,
  // `os.environ[...]`, `session.accessToken,` are references, and a session that
  // quoted compose.yaml's own `OB1_LLM_API_KEY=${OB1_LLM_API_KEY:-}` refused
  // itself (twelfth review pass). A value with no digit is a placeholder or a
  // name — `your-api-key-goes-here`, `REPLACE_WITH_YOUR_KEY`, `********`,
  // `get_random_secret_key()` — each refused a whole session (thirteenth); a
  // real key without a digit is rare, and the entropy rule reads one of 32+.
  ["credential assignment", /(?<![A-Za-z0-9])(?:x-brain-key|MCP_ACCESS_KEY|OB1_[A-Z_]*KEY|OB1_SMOKE_KEY|(?:[A-Z0-9]+_)*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret(?:[_-]?(?:access[_-]?)?key)?(?:[_-]?base)?)|(?:[A-Z0-9]+_)+token|bearer)\b["']?\s*[:=]\s*(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\{|\[|process\.env\b|os\.environ\b|Deno\.env\b|import\.meta\.env\b|[A-Za-z_]\w*(?:\.\w+)+[,;)]?(?:\s|$))(?=[^\s"'`‘’“”«»]*\d)[^\s"'`‘’“”«»]{16,})/di],
  // A credential handed to a command by flag: `--api-key <value>` has no `=`
  // (twelfth review pass). Hyphenated compounds (`--client-secret`,
  // `--refresh-token`), `=` as well as a space; not a path, a `%VAR%`, or
  // docker's `--secret id=…,src=…` spec, and the value carries a digit
  // (thirteenth). A password's floor is six, as in the assignment rule.
  ["credential flag", /(?<![\w-])--(?:[a-z]+-)*(?:api-?key|access-?token|auth-?token|client-?secret|refresh-?token|token|secret(?:-?key)?)(?:\s+|=)(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\[|[\/~.]|\w+=)(?=[^\s"'`‘’“”«»]*\d)[^\s"'`‘’“”«»]{16,})/di],
  ["password flag", /(?<![\w-])--(?:[a-z]+-)*password(?:\s+|=)(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\[|[\/~.]|\w+=)[^\s"'`‘’“”«»]{6,})/di],
  // A password can be short — `POSTGRES_PASSWORD=hunter2` reached the brain under the 16-character floor (first review pass).
  // SMD-4542: a second keyword is no value (`password: password = <it>` takes the second's); a getter's call is
  // stepped over to its default (`os.environ.get("X", "<it>")`); and after an opening quote a value that reads as a
  // token — a digit in it, no whole word of three letters or more — runs to its closing quote on the line, spaces and
  // all, though its first word is short (`password="Kp7m Wq2z R9x"`).
  // - Review pass 1: `${…}` stays a value, as before, since an exclusion sent `${PG_PW:-<it>}`'s default; and quoted
  //   prose or a placeholder (`"Enter your password"`, `"<your password>"`) is read as before, not blanked.
  // - Review pass 2: nor does the quoted branch start a value at a placeholder's `{`, `<` or `$` (`"{{ db_pass_2 }}"`,
  //   `"<pw 1>"`), which db/sensitivity.ts's own password rule skips too.
  // - Review pass 3: a bare reference (`process.env.X`, `os.environ[…]`, `getenv(…)`) stays a value, as before.
  //   Excluding it left `password = process.env.X || "<it>"` with no finding, so refuse sent it whole, the model's
  //   excerpt carried it, and the brain read `PGPASSWORD=process.env.X` standard. The getter's receiver is dotted names
  //   of letters (`os.`, `process.`), so a password glued onto the getter (`<it>getenv(`) is not taken for one.
  // - Review pass 4: a getter's call whose default is already a whole marker, the argument's last, is no value, or the
  //   second scan would find the call once the first had blanked its default.
  // - Review pass 5: the step-over applies only when the default ends the argument. A nested call or an expression
  //   there (`getenv("A", getenv("B"))`, `"<it>" + SUFFIX`) is read as before, the outer call blanked, not half-blanked
  //   into a line the second scan would refuse.
  // - Review pass 6: the default is a quoted literal closed by its own quote's partner, then `,` or `)`. A bare name
  //   (`getenv("X", DEFAULT_PW).encode()`) let the value run past the call's `)`, and a mismatched quote past the
  //   default's end, each into a line the second scan refused; both are read as before, the call blanked.
  ["password assignment", /\b(?:passw(?:or)?d|[A-Z_]*PASSWORD|PGPASSWORD)\b["']?\s*[:=]\s*(?:(?:[A-Za-z_]+\.)*(?:environ\.get|getenv|env\.get|ENV\.fetch)\s*\(\s*["'`][^"'`\n]*["'`]\s*,\s*(?=(?:"[^"'`‘’“”«»\n]*"|'[^"'`‘’“”«»\n]*'|`[^"'`‘’“”«»\n]*`|‘[^"'`‘’“”«»\n]*’|“[^"'`‘’“”«»\n]*”|«[^"'`‘’“”«»\n]*»)\s*[,)]))?(?<q>["'`‘“«])?(?<v>(?!\[|(?:passw(?:or)?d|[A-Z_]*PASSWORD|PGPASSWORD)\b["']?\s*[:=]|(?:[A-Za-z_]+\.)*(?:environ\.get|getenv|env\.get|ENV\.fetch)\s*\(\s*["'`][^"'`\n]*["'`]\s*,\s*["'`‘“«]\[redacted:[^\]\n]*\]["'`’”»]\s*[,)])(?:(?<=["'`‘“«])(?=[^"'`‘’“”«»\n]*\d)(?![^"'`‘’“”«»\n]*\b[a-z]{3,}\b)[^\s"'`‘’“”«»{<$][^"'`‘’“”«»\n]{5,}(?=["'`’”»])|[^\s"'`‘’“”«»]{6,}))/di],
  // Daemonic Brain's own access keys are 64 hex characters (keygen.ts), as are
  // their digests — told apart only by where they sit: a digest follows
  // `name:scope:` in MCP_ACCESS_KEYS or `sha256:`; a bare 64-hex run is a key
  // until proven otherwise (second review pass: the mixed-case rule let every
  // hex string by). …and not the everyday spellings of a digest:
  // `SHA256=<hex>`, `--sha256 <hex>`, `sha256: <hex>`,
  // and `sha256sum`'s own output shape, `<hex>  file` — two spaces then the name (fifth review pass:
  // an actionlint pin line refused a session; sixth: a lookbehind on the WORD sha256sum excused any
  // hex later on that line, a key included). The gap is whitespace on its line, never a line break (SMD-4546:
  // `\s{2}` read a blank line as the gap, and a bare key on its own line before one went out); a non-breaking or
  // other Unicode space is a gap still, as db/sensitivity.ts reads it after its fold (review pass 3).
  // A work claim's token (migration 115, SMD-3598): `wc_` and 64 lowercase hex digits, which proves a claim to any
  // agent under the key that holds it. The 64-hex rule never sees it — its lookbehind refuses a run after `_` — and
  // the entropy rule skips hex (SMD-3615). Read on the raw text, a URL's included. An underscore beside it does not
  // excuse it (markdown's `_…_`, a `claim_` prefix), nor upper case (a model may echo one so): the token is the run.
  // Nor does a letter or digit glued before it (SMD-4544: `xwc_…`, `%3Dwc_…` went out, a lookbehind refusing them), nor
  // a hex character glued after it (review pass 1: `wc_<hex>expires`, `…Done`, `…2026` went out, a guard reading 65
  // hex as no token): the run of 64 or more is the token, blanked whole. A name ending in `wc` right before `_` and a
  // digest is unlikely, and a shorter run is still no token.
  ["work-claim token", /wc\\?_[0-9a-f]{64,}/i], // `wc\_` as markdown escapes it (SMD-3602)
  ["64-hex token (a raw key, or a digest out of its context)", /(?<![0-9a-f])(?<!:(?:read|write|capture|forward):)(?<!sha-?256\s*[:=]\s*)(?<!--sha-?256\s+)(?<![A-Za-z0-9_-])(?:0x)?[0-9a-f]{64}(?![0-9a-f])(?!(?<=(?:^|\n)[ \t]*(?:0x)?[0-9a-f]{64})[^\S\r\n\u2028\u2029\v\f]{2}\S)/i],
  // SMD-4592. A hex key of 96 or 128 digits (a 64-byte secret, an expanded ed25519 key) is found as the 64-hex rule
  // finds its own, by a rule of its own so that rule's name and marker stay. A SHA-384 or SHA-512 digest is no key in its
  // spellings: `sha512:`, `SHA384=`, `--sha512 <hex>`, and `sha512sum`'s or `b2sum`'s `<hex>  file`. Over 3.6 million
  // transcript lines, no 96- or 128-hex run was in a prompt or an answer, so nothing else is exempt. A run of 32, 40 or
  // 48 (a trace id, a git sha) or past 128 (a device's EDID dump, pasted from ioreg) is no key here.
  // A Nostr secret key: `nsec1` and 58 bech32 characters, in any case; the entropy rule's mixed-case test never passes
  // it. No word boundary at either end (review pass 1: `_nsec1…_`, markdown's italics, and `key_nsec1…` were missed),
  // only no 59th bech32 character after it.
  // A BIP-39 mnemonic is read by code, below the table: `mnemonicSpans`.
  ["96- or 128-hex token (a raw key, or a digest out of its context)", /(?<![0-9a-f])(?<!sha-?(?:384|512)\s*[:=]\s*)(?<!--sha-?(?:384|512)\s+)(?<![A-Za-z0-9_-])(?:0x)?(?:[0-9a-f]{128}|[0-9a-f]{96})(?![0-9a-f])(?!(?<=(?:^|\n)[ \t]*(?:0x)?(?:[0-9a-f]{128}|[0-9a-f]{96}))[^\S\r\n\u2028\u2029\v\f]{2}\S)/i],
  ["nostr secret key", /nsec1[02-9ac-hj-np-z]{58}(?![02-9ac-hj-np-z])/i],
];
const BIP39_INDEX: ReadonlyMap<string, number> = new Map(BIP39.split("|").map((w, i) => [w, i]));
/**
 * The spans of a text that are a BIP-39 mnemonic, a wallet's whole secret (SMD-4592 review pass 1). A RUN is twelve to
 * thirty-six words of the list in a row, any case, each gap between two of them no letter and sixteen characters at
 * most: white space, a numbered list's `1.`, `2)`, `(3)`, `4:` or `5 -`, a markdown list's `- `, a table's ` | `, a
 * JSON array's `", "`. A run is a mnemonic when a WINDOW of it, twelve, fifteen, eighteen, twenty-one or twenty-four
 * words in a row, holds BIP-39's checksum (the last n/3 bits of the words' 11-bit indices are the first bits of the
 * SHA-256 of the rest) and at least half its words are distinct. Its span is the whole run.
 * - The checksum: prose of twelve list words in a row (`you can also just run this test again then check what
 *   output`) passes one window in sixteen, a list of identifiers as often; a real mnemonic always does.
 * - Half distinct: a dump of one or two words (`True False …`, `word word …`) is no wallet's.
 * - Thirty-six at most: a mnemonic is twenty-four words or fewer, a few prose words beside it, and a longer run is a
 *   list (the word list itself, a column of names); its every window would be tried, and one in sixteen holds.
 * - The budget: 4,096 checksums a text. Past it, a run still unread is taken as a mnemonic, so no input is slow and
 *   none gets through by length.
 * The hook's `mnemonicSpans`, copied (its text and these types): db/test-live.ts [51] reads both on one battery.
 * Measured over 3.6 million transcript lines, as this reads them: no mnemonic in a prompt or an answer; 53 in tool
 * output, which the hook does not scan, 40 of them this ticket's own test vectors and the rest lists of names.
 */
export function mnemonicSpans(text: string): { at: number; end: number }[] {
  const GAP = 16, LEAST = 12, MOST = 36;
  let budget = 4096;
  const holds = (ids: number[]) => {
    const csBits = ids.length / 3;
    let bits = 0n;
    for (const id of ids) bits = (bits << 11n) | BigInt(id);
    const cs = Number(bits & ((1n << BigInt(csBits)) - 1n));
    let entropy = bits >> BigInt(csBits);
    const bytes = new Uint8Array((ids.length * 11 - csBits) / 8);
    for (let k = bytes.length - 1; k >= 0; k--) { bytes[k] = Number(entropy & 255n); entropy >>= 8n; }
    return createHash("sha256").update(bytes).digest()[0] >> (8 - csBits) === cs;
  };
  const isMnemonic = (run: { id: number; at: number; end: number }[]) => {
    if (run.length > MOST) return false;
    for (const n of [12, 15, 18, 21, 24]) {
      for (let i = 0; i + n <= run.length; i++) {
        const ids = run.slice(i, i + n).map((w) => w.id);
        if (new Set(ids).size * 2 < n) continue;
        if (--budget < 0 || holds(ids)) return true;
      }
    }
    return false;
  };
  const spans: { at: number; end: number }[] = [];
  let run: { id: number; at: number; end: number }[] = [];
  const flush = () => { if (run.length >= LEAST && isMnemonic(run)) spans.push({ at: run[0].at, end: run[run.length - 1].end }); run = []; };
  for (const m of text.matchAll(/[A-Za-z]+/g)) {
    const id = BIP39_INDEX.get(m[0].toLowerCase());
    if (id === undefined || (run.length && m.index! - run[run.length - 1].end > GAP)) flush();
    if (id !== undefined) run.push({ id, at: m.index!, end: m.index! + m[0].length });
  }
  flush();
  return spans;
}
/** The hook's URL_BLIND: the rules that read the text with its URLs and base64 payloads blanked, as the hook runs them (a hex id in a URL's path is an address). */
const URL_BLIND = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
const RESTRICTED = [
  ...PATTERNS.restricted.map(([source, flags, label]) => [new RegExp(source, flags), label, false] as const),
  ...SECRET_SHAPES.map(([name, re]) => [new RegExp(re.source, re.flags.replace("d", "")), name, URL_BLIND.has(name)] as const),
];
/** The hook's blanking: each URL and base64 payload spaced out, offsets kept. */
const blankUrls = (text: string) =>
  text.replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (u) => " ".repeat(u.length)).replace(/\bbase64,[A-Za-z0-9+/=]+/g, (b) => " ".repeat(b.length));
const PERSONAL = PATTERNS.personal.map(([source, flags, label]) => [new RegExp(source, flags), label] as const);
/**
 * Characters that show nothing and hide inside a word: the soft hyphen, the combining grapheme joiner, the Hangul
 * fillers, the Arabic letter mark, the Mongolian vowel separator, zero-width and bidirectional controls, variation
 * selectors and their supplement (U+E0100–E01EF), the BOM, and the tag characters (U+E0000–E007F; outside the BMP,
 * the class is read with the `u` flag).
 */
const HIDDEN_RANGES: readonly (readonly [number, number])[] = [
  [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e],
  [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];
const HIDDEN = new RegExp(`[${HIDDEN_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join("")}]`, "gu");

export type Tier = "restricted" | "personal" | "standard";

/** Text as the patterns read it: NFKC-folded, the HIDDEN characters dropped. */
export function sensitivityText(text: string): string {
  return text.normalize("NFKC").replace(HIDDEN, "");
}

/** A thought's tier by the patterns, with the labels that set it: the first restricted match alone, else every personal one. */
export function sensitivityOf(raw: string): { tier: Tier; labels: string[] } {
  const text = sensitivityText(raw);
  let blanked: string | undefined;
  for (const [re, label, urlBlind] of RESTRICTED) {
    if (re.test(urlBlind ? (blanked ??= blankUrls(text)) : text)) return { tier: "restricted", labels: [label] };
  }
  if (mnemonicSpans(text).length) return { tier: "restricted", labels: ["bip-39 mnemonic"] }; // read by code, as the hook reads it (SMD-4592)
  const labels = PERSONAL.filter(([re]) => re.test(text)).map(([, label]) => label);
  return labels.length ? { tier: "personal", labels: [...new Set(labels)] } : { tier: "standard", labels: [] };
}

/** A tier's rank: 0 absent, empty or standard (any case, any surrounding white space), 1 personal, 2 restricted; null for anything else, which is left. */
export function tierRank(v: unknown): number | null {
  if (v === null || v === undefined) return 0;
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  return t === "" || t === "standard" ? 0 : t === "personal" ? 1 : t === "restricted" ? 2 : null;
}

/**
 * A tier in SQL as tierRank reads it: lower-cased, JavaScript's white space (its trim's: the no-break and Unicode
 * spaces and the BOM too) stripped from both ends. The class carries those characters raw, so the database must be
 * UTF8 (the stack's is): a LATIN1 database cannot hold them and refuses the statement.
 */
export const sqlTier = (expr: string) => `lower(regexp_replace(${expr}, '^[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g'))`;

export const RANK: Readonly<Record<Tier, number>> = { standard: 0, personal: 1, restricted: 2 };
export const TIER_OF_RANK: readonly Tier[] = ["standard", "personal", "restricted"];

// ── The hold-back: what keeps a row from a model (weekly-digest, lint-sweep's Tier 3) ──

/** The rows whose whole text one statement reads for the patterns: a window of long documents is read a batch at a time, never whole. */
export const PATTERN_BATCH = 100;
/** The bytes one statement of that read takes, where a caller gives them (lint-sweep: octet_length; a row past it alone): a batch of long documents is not held at once. */
export const PATTERN_BYTES = 16 * 1024 * 1024;

/** The tiers held back: `restricted` always, `personal` unless the caller includes it. */
export const heldTiers = (includePersonal: boolean): readonly string[] => (includePersonal ? ["restricted"] : ["restricted", "personal"]);

/**
 * Whether `public.thoughts` has `schemas/enhanced-thoughts`' sensitivity_tier column, found in the catalog, not
 * information_schema, which hides a column the role may not read. With `mustRead`, such a column throws `refusal`:
 * a reader that cannot see the column cannot hold back the rows it marks.
 */
export async function sensitivityColumn(sql: SQL, mustRead: boolean, refusal: string): Promise<boolean> {
  const [cols] = await sql`
    SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                   WHERE attrelid = 'public.thoughts'::regclass AND attname = 'sensitivity_tier' AND NOT attisdropped) AS has_sensitivity`;
  const has = Boolean(cols.has_sensitivity);
  if (mustRead && has) {
    const [{ readable }] = await sql`SELECT has_column_privilege('public.thoughts', 'sensitivity_tier', 'SELECT') AS readable`;
    if (!readable) throw new Error(refusal);
  }
  return has;
}

/**
 * The SQL conditions, each led by AND, that leave out a row whose tier is one the text array `param` names: by the
 * column where `hasColumn`, and by `metadata.sensitivity_tier` always, each read as tierRank reads it. The tier a row's
 * metadata carries counts as the column's does: an import through the ingestion pipeline sets the facet, and the column
 * keeps its default 'standard' (SMD-2493). Without the column the key is the tier.
 */
export function tierExcluded(hasColumn: boolean, param: string): string {
  let where = "";
  if (hasColumn) where += ` AND (sensitivity_tier IS NULL OR ${sqlTier("sensitivity_tier")} <> ALL(${param}))`;
  where += ` AND (metadata->>'sensitivity_tier' IS NULL OR ${sqlTier("metadata->>'sensitivity_tier'")} <> ALL(${param}))`;
  return where;
}

/**
 * The ids the patterns hold back among `rows`: each row's `sent` (what its prompt would carry) and its whole text, read
 * again, PATTERN_BATCH at a time, so a secret past the part sent is seen. A row that second read does not return
 * (deleted, or out of sight) is held back too. `onText`, given, sees each row's whole text as it is read (lint-sweep's
 * Tier 3 puts it to the egress gate's marker). A row's `bytes`, given (its size in bytes), ends a batch at PATTERN_BYTES.
 */
export async function heldByPatterns(sql: SQL, rows: readonly { id: string; sent: string; bytes?: number }[], tiers: readonly string[], onText?: (id: string, text: string) => void): Promise<Set<string>> {
  const held = new Set<string>();
  const hold = new Set(tiers);
  for (let i = 0; i < rows.length;) {
    let n = 0;
    for (let size = 0; i + n < rows.length && n < PATTERN_BATCH && (n === 0 || size + (rows[i + n].bytes ?? 0) <= PATTERN_BYTES); n++) size += rows[i + n].bytes ?? 0;
    const batch = rows.slice(i, i + n);
    i += n;
    const texts = (await sql.unsafe("SELECT id::text AS id, content FROM thoughts WHERE id = ANY($1::uuid[])", [sql.array(batch.map((r) => r.id), "TEXT")])) as { id: string; content: string }[];
    const whole = new Map(texts.map((t) => [t.id, t.content]));
    for (const r of batch) {
      const text = whole.get(r.id);
      if (text !== undefined) onText?.(r.id, text);
      if (text === undefined || hold.has(sensitivityOf(`${r.sent}\n${text}`).tier)) held.add(r.id);
    }
  }
  return held;
}
