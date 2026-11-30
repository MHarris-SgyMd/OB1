/**
 * lib/secrets.mjs — the session hook's secret scan and its redaction of a text
 * (SMD-2127; moved here by SMD-4338): the named patterns, the entropy rule, a
 * hit's span, a key block grown over its lines, the marker a span becomes, and
 * OB1_CAPTURE_ON_SECRET read as a mode. It imports nothing: the agent runner's
 * gate and the brain's sensitivity table read the same patterns. An episode's
 * redaction, which renders the summary, stays with the summary. node:crypto's
 * SHA-256 checks a mnemonic's checksum (SMD-4592).
 */
import { createHash } from "node:crypto";

// ── Secret scan ──────────────────────────────────────────────────────────────

function entropyBits(token) {
  const counts = new Map();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) { const p = n / token.length; h -= p * Math.log2(p); }
  return h;
}

/**
 * The span a high-entropy token's redaction takes (SMD-2127; its first review
 * pass found the token a proper subset of the secret, so a fragment was sent
 * where the episode used to be refused). The token is widened over `/`-joined
 * runs that read as more of it — base64 carries `/`, which the token class
 * leaves out so a path splits into segments — a run of four or more with a
 * digit or a capital and not word-shaped, so a path's `Projects/x/` beside a
 * token stays. Then, `=` and `_` being in the class, `LINEAR_API_KEY=lin_api_…`
 * is ONE token: the span starts after a snake-case `NAME=` — an underscore
 * required, since a base64 body carries `=` too and never `_` — so the marker
 * keeps the name, as the assignment rule's does. The judgement is the token's
 * as matched; only the span moves.
 */
function tokenSpan(text, at, end) {
  const RUN = /[A-Za-z0-9+_=-]/;
  // A run reads as more of the token when it is four or more, carries a digit
  // or both cases, has no hyphen (`SMD-2127`) and is not word-shaped —
  // `HEAD`, `README` are words, not base64 (second review pass).
  const tokenish = (run) => run.length >= 4 && !run.includes("-") && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))) && (run.match(/[a-z]{3,}/g) ?? []).join("").length / run.length < 0.6;
  const leftRun = (slash) => { let i = slash; while (i > 0 && RUN.test(text[i - 1])) i--; return i; };
  const rightRun = (slash) => { let i = slash + 1; while (i < text.length && RUN.test(text[i])) i++; return i; };
  // A run that does not read as token joins too when the run beyond it does:
  // a base64 body's own short or lowercase run sits between two longer ones,
  // and stopping at it left a fragment (second review pass: 2% of random keys).
  for (;;) {
    if (text[at - 1] !== "/") break;
    const i = leftRun(at - 1);
    if (tokenish(text.slice(i, at - 1))) { at = i; continue; }
    if (text[i - 1] === "/") { const j = leftRun(i - 1); if (tokenish(text.slice(j, i - 1))) { at = j; continue; } }
    break;
  }
  for (;;) {
    if (text[end] !== "/") break;
    const i = rightRun(end);
    if (tokenish(text.slice(end + 1, i))) { end = i; continue; }
    if (text[i] === "/") { const j = rightRun(i); if (tokenish(text.slice(i + 1, j))) { end = j; continue; } }
    break;
  }
  const t = text.slice(at, end);
  const eq = t.indexOf("=");
  if (eq > 0 && t.length - eq - 1 >= 16 && /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(t.slice(0, eq))) at += eq + 1;
  return [at, end];
}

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

/** The patterns, named so a refusal can say WHAT kind of thing it saw without showing it. */
export const SECRET_PATTERNS = [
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
  // with `[` is a placeholder — `[YOUR_API_KEY]`, `[redacted]`, the hook's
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

const BIP39_INDEX = new Map(BIP39.split("|").map((w, i) => [w, i]));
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
 * Measured over 3.6 million transcript lines, as this reads them: no mnemonic in a prompt or an answer; 53 in tool
 * output, which the hook does not scan, 40 of them this ticket's own test vectors and the rest lists of names.
 */
export function mnemonicSpans(text) {
  const GAP = 16, LEAST = 12, MOST = 36;
  let budget = 4096;
  const holds = (ids) => {
    const csBits = ids.length / 3;
    let bits = 0n;
    for (const id of ids) bits = (bits << 11n) | BigInt(id);
    const cs = Number(bits & ((1n << BigInt(csBits)) - 1n));
    let entropy = bits >> BigInt(csBits);
    const bytes = new Uint8Array((ids.length * 11 - csBits) / 8);
    for (let k = bytes.length - 1; k >= 0; k--) { bytes[k] = Number(entropy & 255n); entropy >>= 8n; }
    return createHash("sha256").update(bytes).digest()[0] >> (8 - csBits) === cs;
  };
  const isMnemonic = (run) => {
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
  const spans = [];
  let run = [];
  const flush = () => { if (run.length >= LEAST && isMnemonic(run)) spans.push({ at: run[0].at, end: run[run.length - 1].end }); run = []; };
  for (const m of text.matchAll(/[A-Za-z]+/g)) {
    const id = BIP39_INDEX.get(m[0].toLowerCase());
    if (id === undefined || (run.length && m.index - run[run.length - 1].end > GAP)) flush();
    if (id !== undefined) run.push({ id, at: m.index, end: m.index + m[0].length });
  }
  flush();
  return spans;
}

/** The patterns that read the URL-blanked text: shapes, not prefixes. */
const URL_BLIND = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/** The patterns that read where a line starts, left out of a soft-wrapped view's pass (SMD-4543). */
const LINE_BOUND = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/** Each pattern once more with the `g` flag, for matchAll — the table's own objects stay stateless for exec. */
const GLOBAL = new Map();
const globalOf = (re) => { let g = GLOBAL.get(re); if (!g) { g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`); GLOBAL.set(re, g); } return g; };

/**
 * Scan a text. Returns [] when clean, else one entry per finding: the pattern's
 * name and where — `at`, a 0-based character offset, to `end` — never the
 * matched text; the FIRST match of each pattern, or every match with
 * `{ every: true }`, which a redaction needs (SMD-2127). Besides
 * the patterns: a 32+ character token of mixed case and digits with high
 * entropy — a key or token by shape. What is NOT a token: hex (a sha, a digest, a uuid —
 * no mixed case), a path (split at its slashes), a URL's path or query (a
 * document id), a base64 data URI, a file name, and a word-shaped identifier
 * (`getUserAccountBalanceById2026Version3`: mostly lowercase runs). The bar is
 * 4.5 bits per character under 48 characters and 4.2 from there — a real key
 * measures 5 and up; an identifier 4.4 (first review pass: six realistic
 * false positives, each of which would have refused a whole session). `skip`
 * lists `[at, end)` spans another scan has judged whole: a hit wholly inside one
 * is passed over (SMD-4502). `{ softWrap: true }` reads the named patterns once
 * more over the text's soft-wrapped view (softWrapped, below) and returns the
 * union, at the text's own offsets (SMD-4543).
 */
export function scanForSecrets(text, { every = false, skip = [], softWrap = false } = {}) {
  const findings = [];
  // URLs and base64 payloads blanked in place (offsets kept) for the shape
  // rules — the 64-hex rule and the token scan: a hex id in a URL's path (a
  // sha256 repository's commit, a blob) is an address, not a pasted key (third
  // review pass). The named patterns run over the full text — a key inside a
  // URL's query is caught by its prefix or by the `?key=` rule above.
  const urlBlanked = (t) => t
    .replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (u) => " ".repeat(u.length))
    .replace(/\bbase64,[A-Za-z0-9+/=]+/g, (b) => " ".repeat(b.length));
  const blanked = urlBlanked(text);
  // The view's pass (SMD-4543) leaves out the rules that read a line's start: the 64-hex rule's `sha256sum` exemption
  // wants its digest at the start of a line, which a joined line no longer is.
  const named = (input, inputBlanked, view) => { for (const [name, re] of SECRET_PATTERNS) {
    if (view && LINE_BOUND.has(name)) continue;
    for (const m of (URL_BLIND.has(name) ? inputBlanked : input).matchAll(globalOf(re))) {
      // The span: the `v` group's indices where the rule names a value, else the match.
      let [at, end] = m.indices?.groups?.v ?? [m.index, m.index + m[0].length];
      if (m.groups?.q) {
        // The rule consumed an OPENING quote, so the value runs to its close,
        // spaces included — `password: "correct horse battery"` — where the
        // class stopped at the first space and the tail was sent (second
        // review pass). No close on the line: the class's stop stands.
        const close = m.input.indexOf(QUOTE_CLOSE[m.groups.q] ?? m.groups.q, end), line = m.input.indexOf("\n", end);
        const closes = close !== -1 && (line === -1 || close < line);
        // On the soft-wrapped view (SMD-4543 review pass 1) the close must be the value's own: at most one wrap from the
        // value's start, no other quote before it, and no letter, digit or underscore after it — or an unclosed quote
        // ran on to an apostrophe or a later quote and blanked the prose between. Judged from the value's start, so the
        // quoted branch, whose value ends at its own close, is held to it too (review pass 2: `'<it>⏎I'll` blanked the
        // `I`). A view's finding that fails is dropped; the text's own reading of that value stands.
        if (view && !(closes && ownClose(text, at, close))) continue;
        if (closes) end = close;
      } else if (m.indices?.groups?.v) {
        // A value class of `[^\s"']` runs to the next space: a closing bracket,
        // backtick or full stop after the value is the sentence's, not the
        // secret's, and stays in the text — two characters at most, `x).`; a
        // longer run is the value's own (first and second review passes).
        for (let n = 0; n < 2 && end > at + 1 && /[.,;:)\]}`>]/.test(m.input[end - 1]); n++) end--;
      }
      // A hit wholly inside a span another scan judged is that scan's (SMD-4502): passed over, so the rule's next
      // match, outside it, is still this scan's first.
      if (judgedElsewhere({ at, end }, skip)) continue;
      findings.push({ reason: name, at, end });
      if (!every) break;
    }
  } };
  named(text, blanked, false);
  if (softWrap) { const view = softWrapped(text); if (view !== text) named(view, urlBlanked(view), true); }
  // A BIP-39 mnemonic, by code (SMD-4592 review pass 1): its run may cross lines, so no soft-wrapped view is needed.
  for (const span of mnemonicSpans(text)) {
    if (judgedElsewhere(span, skip)) continue;
    findings.push({ reason: "bip-39 mnemonic", ...span });
    if (!every) break;
  }
  for (const m of blanked.matchAll(/[A-Za-z0-9+_=-]{32,}/g)) {
    const t = m[0];
    if (!/[a-z]/.test(t) || !/[A-Z]/.test(t) || !/[0-9]/.test(t)) continue;
    if (/^[\w.-]+\.(?:md|ts|mjs|js|json|sql|yml|yaml|txt|sh)$/.test(t)) continue; // a file name
    const wordish = (t.match(/[a-z]{3,}/g) ?? []).join("").length / t.length;
    if (wordish >= 0.6) continue; // an identifier, not a key
    if (entropyBits(t) < (t.length >= 48 ? 4.2 : 4.5)) continue;
    const [at, end] = tokenSpan(blanked, m.index, m.index + t.length); // the span, the token widened and its name dropped (SMD-2127)
    if (judgedElsewhere({ at, end }, skip)) continue;
    findings.push({ reason: "high-entropy token", at, end });
  }
  findings.sort((a, b) => a.at - b.at || a.end - b.end);
  // The two passes can find one span twice, and without `every` a rule once in each: the first of each kept, in one
  // pass over a key set (a text of thousands of findings stays linear).
  const seen = new Set();
  return findings.filter((f) => { const k = every || f.reason === "high-entropy token" ? `${f.reason}\u0000${f.at}\u0000${f.end}` : f.reason; if (seen.has(k)) return false; seen.add(k); return true; });
}
/** Whether the quote at `close` closes the value that starts at `at` in a soft-wrapped view: at most one line break between,
 * no other quote between, and no letter, digit or underscore after it, in the text as written (SMD-4543 review passes 1
 * and 2). */
const ownClose = (text, at, close) => {
  const between = text.slice(at, close);
  return (between.match(/\r\n|\r|\n/g) ?? []).length <= 1 && !/["'`‘’“”«»]/.test(between) && !/[\p{L}\p{N}_]/u.test(text[close + 1] ?? "");
};
/**
 * A text's SOFT-WRAPPED view (SMD-4543): a lone line break read as spaces, one for each of its characters, so every
 * offset is the text's own. A quoted value carried to its closing quote only on its line was cut at a soft wrap —
 * `password = "correct horse⏎battery staple 42"` blanked `correct` and sent the rest — where the summary keeps the
 * outcome's lines. A blank line still ends a value: a paragraph break is not a wrap.
 */
export const softWrapped = (t) => t.replace(/(?<![\r\n])(?:\r\n|\r|\n)(?![\r\n])/g, (m) => " ".repeat(m.length));

// ── Redaction (SMD-2127) ─────────────────────────────────────────────────────

/** How a hit is met: `redact` (the default) blanks the span and sends the rest; `refuse` drops the episode, as every hit was met before SMD-2127. */
export const SECRET_MODES = ["redact", "refuse"];
/**
 * OB1_CAPTURE_ON_SECRET as a mode, or an error naming what it takes — read once
 * by main() for the hook path, --dry-run and --check: a misspelling takes
 * neither mode in silence (a hook that took `refuse` for a typo would drop
 * sessions its operator meant to keep; one that took `redact` would send what
 * its operator meant to hold back).
 */
export function secretMode(env = process.env) {
  const raw = env.OB1_CAPTURE_ON_SECRET;
  if (raw === undefined || raw === "") return { mode: "redact" };
  if (SECRET_MODES.includes(raw)) return { mode: raw };
  return { error: `OB1_CAPTURE_ON_SECRET takes ${SECRET_MODES.join(" or ")}, not "${raw}"` };
}
/** A typographic quote or a guillemet closes with its partner; the straight quotes and the backtick with themselves (third review pass: pass 2's extension knew `"` and `'`, and a value in curly quotes still sent its tail). */
const QUOTE_CLOSE = { "‘": "’", "“": "”", "«": "»" };
/** The reasons whose span is KEY MATERIAL — what a block of base64 lines is made of. */
const KEY_MATERIAL = new Set(["high-entropy token", "private key block", "64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/**
 * A whitespace-delimited run that reads as a line of a key block: base64
 * characters alone, thirty-two or more (or four or more ending in `=`, a
 * block's padded last line), with a digit or both cases, and not word-shaped
 * — a long word or a camel-case identifier beside a token is not key material.
 */
const blockLine = (run) => /^[A-Za-z0-9+/=]+$/.test(run) && (run.length >= 32 || (run.length >= 4 && run.endsWith("="))) && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))) && (run.match(/[a-z]{3,}/g) ?? []).join("").length / run.length < 0.6;
/**
 * A run that is contiguous key material — base64 characters alone, four or
 * more, with a digit or both cases. NO word-shape guard (fifth review pass): a
 * real key line can read word-shaped by chance, and a run adjacent to a
 * CONFIRMED block line is key material whatever its shape — contiguity beats
 * the per-run heuristic, and the coarse backstop must not share the detector's
 * word-shape blind spot. Taken only once a full block line is in hand — and
 * the hit's own line can be that block line, so a word beside a key alone on
 * its line is taken: a camel-case word, a capitalised word beside a base64
 * key's line. Beside a line of hex alone, a capitalised word with no key-shaped
 * run beyond it is not (SMD-4588, `growBlock`).
 */
const contiguousKey = (run) => run.length >= 4 && /^[A-Za-z0-9+/=]+$/.test(run) && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run)));
/** A line of hex alone, in any case, an `0x` or `0X` before it or not. */
const hexLine = (run) => /^(?:0x)?[0-9a-f]+$/i.test(run);
/** A capitalised word — a capital, then lower case only: the sentence-opening word a hex key's line meets in prose (SMD-4588). */
const capitalisedWord = (run) => /^[A-Z][a-z]+$/.test(run);
/** Whether the next run on, beyond a capitalised word in the direction of growth, is key-shaped — a capitalised word too: then the growth before SMD-4588 went on past the word, and the word is taken (SMD-4588 review pass 3). */
const keyAfter = (n) => !!n && contiguousKey(n.run);
/**
 * A key-material span grown over the block it sits in. The hit's own
 * whitespace-run is re-taken when it reads as a block line — the `/tail`
 * `tokenSpan` left out of a bare token to spare a path — then the runs on
 * either side that read as block lines, and the key-shaped runs beyond them
 * (`contiguousKey`) — when the hit's own line is hex alone, a capitalised word
 * with no key-shaped run beyond it excepted (`keyAfter`).
 * A block of base64 — a PEM body, PGP armor, a wrapped blob — was blanked run
 * by run, and a `/` at the span's edge (base64 carries `/`, which the token
 * class leaves out) stopped the growth, so an interior line with no run of
 * thirty-two, or a short trailing line, went out verbatim, the second scan
 * clean, where the episode used to be refused (third and fourth review
 * passes). A run that is not a block line — a token in a path or a sentence, a
 * `NAME=value` — keeps its tight span; a block split by such a run leaves key
 * material the growth cannot reach; a span that ends up crossing a newline is
 * a multi-line blob the caller REFUSES (SMD-2127 scope call), so the block need
 * not be blanked precisely — only detected.
 */
function growBlock(text, at, end) {
  const runStart = (i) => { let j = i; while (j > 0 && !/\s/.test(text[j - 1])) j--; return j; };
  const runEnd = (i) => { let j = i; while (j < text.length && !/\s/.test(text[j])) j++; return j; };
  let anchored = false, hex = false;
  {
    // The hit's own LINE, snapped to only when it is a single block-shaped run
    // — a wrapped blob's line, its `/tail` included — never a path or a
    // sentence, which carry spaces or short word segments (fourth review pass:
    // a run-boundary snap swallowed `/Users/.../` and a trailing `/HEAD`).
    const ls = text.lastIndexOf("\n", at - 1) + 1;
    let le = text.indexOf("\n", end); if (le === -1) le = text.length;
    const line = text.slice(ls, le), trimmed = line.trim();
    if (trimmed && !/\s/.test(trimmed) && blockLine(trimmed)) { at = ls + (line.length - line.trimStart().length); end = at + trimmed.length; anchored = true; hex = hexLine(trimmed); }
  }
  const grow = (up) => {
    // A line of hex alone never grows over a capitalised word with no key-shaped run beyond it: a hex key wrapped over lines
    // goes on in hex, never in `Please rotate it.` or `the API Token`, and taking one made the key a multi-line block, the
    // whole episode refused where its one line is blanked (SMD-4588). Any other key-shaped run beside it — a hex tail, a
    // password, a short base64 run — is taken as before (review pass 1: a rule taking only hex of the key's case sent a
    // password pasted under the key), and so is a word a key-shaped run follows, a capitalised word included — a label
    // before its value (`Password⏎<pw>`, `Client Secret⏎<v>`, `Password⏎Sunshine`; review passes 2 and 3: sparing the
    // label sent the value the span had blanked). So the span is the one before SMD-4588 less at most that one word at
    // each end: every run that growth took is key-shaped, so it took such a word and stopped there.
    let full = anchored;
    const next = (from, to) => {
      const ws = up ? /\s+$/.exec(text.slice(0, from)) : /^\s+/.exec(text.slice(to));
      if (!ws) return null;
      const s = up ? runStart(from - ws[0].length) : to + ws[0].length;
      const e = up ? from - ws[0].length : runEnd(to + ws[0].length);
      return { s, e, run: text.slice(s, e) };
    };
    for (let n = next(at, end); n; n = next(at, end)) {
      const { s, e, run } = n;
      if (blockLine(run)) { if (up) at = s; else end = e; full = true; continue; }
      if (full && contiguousKey(run) && !(hex && capitalisedWord(run) && !keyAfter(next(s, e)))) { if (up) at = s; else end = e; continue; }
      break;
    }
  };
  grow(true); grow(false);
  return [at, end];
}
/** Whether a finding lies wholly inside one of the `[at, end)` spans another scan has judged (SMD-4502). */
export const judgedElsewhere = (f, skip) => skip.some(([at, end]) => f.at >= at && f.end <= end);
/** The marker a span becomes: what kind of thing was there — never how long, never what. */
export const redactionMarker = (reasons) => `[redacted:${reasons.join(", ")}]`;
/**
 * Every span the scan finds, blanked in place. Overlapping and adjacent spans
 * are ONE — the live case was a credential assignment, a linear key and a
 * high-entropy token at one site — sorted by start and replaced RIGHT TO LEFT,
 * so an earlier offset stays true after a later span has changed the length.
 * Returns { text, spans, blocks }: `spans` are the single-line redactions taken,
 * each its reasons and its offset in the text returned (where its marker sits);
 * `blocks` are the spans that cross a newline — a multi-line key blob the caller
 * refuses rather than trust a precise blanking (SMD-2127). Nothing of the match.
 * `skip` lists `[at, end)` spans of the text another scan has already judged
 * whole: a finding wholly inside one is left as it is (SMD-4502, the summary's
 * listed prompts and title, which the scan of each whole prompt judged).
 * `softWrap` scans the text's soft-wrapped view too (SMD-4543, the outcome): a span
 * crossing only a soft wrap is a value cut by a wrap, blanked, not a block.
 */
export function redactSecrets(text, { skip = [], softWrap = false } = {}) {
  const spans = [];
  // Key material grown over its block first (third review pass). Findings come
  // sorted by start, and the coalescing below reads them in that order; growth
  // can break it, since past a block line a span grows left over key-shaped
  // runs, a `name=value` run of base64 characters among them, and a merged span
  // then keeps the earlier finding's start (SMD-4590).
  const found = scanForSecrets(text, { every: true, skip, softWrap }).map((f) => { if (!KEY_MATERIAL.has(f.reason)) return f; const [at, end] = growBlock(text, f.at, f.end); return { ...f, at, end }; });
  for (const f of found) {
    const last = spans[spans.length - 1];
    // Whether this finding is key material grown over lines, judged on its own span (SMD-4543 review pass 1).
    const kmLines = KEY_MATERIAL.has(f.reason) && text.slice(f.at, f.end).includes("\n");
    if (last && f.at <= last.end) { last.end = Math.max(last.end, f.end); if (!last.reasons.includes(f.reason)) last.reasons.push(f.reason); last.kmLines ||= kmLines; continue; }
    spans.push({ reasons: [f.reason], at: f.at, end: f.end, kmLines });
  }
  // A span crossing a newline is MULTI-LINE key material — a pasted key block.
  // The scope call (SMD-2127): a blob is REFUSED, not redacted, since a precise
  // blanking of a block leaked over four review passes (a fragment the second
  // scan could not see); only a secret confined to one line is blanked and
  // sent. Marked before the offsets shift; the span is blanked here too (so the
  // text a bug might still send is best-effort clean), but a block makes the
  // caller refuse.
  // Under softWrap (SMD-4543) a span crossing only a soft wrap is a value, not a block, unless key material in it grew
  // over its block's lines — judged on that finding's own span, not on the merged span's reasons (review pass 1: a
  // wrapped value merged with a one-line token was dropped as a block, blanked and never counted).
  const view = softWrap ? softWrapped(text) : text;
  for (const span of spans) span.multiline = text.slice(span.at, span.end).includes("\n") && (view.slice(span.at, span.end).includes("\n") || span.kmLines);
  for (const span of spans) delete span.kmLines;
  let out = text;
  for (let i = spans.length - 1; i >= 0; i--) out = out.slice(0, spans[i].at) + redactionMarker(spans[i].reasons) + out.slice(spans[i].end);
  // The spans as they sit in the text RETURNED — each marker's place, where a
  // reader of the blanked text looks — an earlier marker having moved every
  // later one (second review pass: the offsets were the input's).
  let delta = 0;
  for (const span of spans) { const taken = span.end - span.at; span.at += delta; span.end = span.at + redactionMarker(span.reasons).length; delta += span.end - span.at - taken; }
  return { text: out, spans: spans.filter((x) => !x.multiline), blocks: spans.filter((x) => x.multiline) };
}
/**
 * `<reason> at char N in <source>` per span, for the message, the log and the
 * dry run — one entry per reason and source, its offsets listed to three and
 * counted past that, eight entries then a count (first review pass: a password
 * in each of thirty prompts was thirty identical entries and a 1.4 KB line).
 * The offset is into the prompt, the outcome or the title named — `--dry-run`
 * prints each — or into the text as rendered.
 */
export function describeRedactions(rs) {
  const groups = new Map();
  for (const r of rs) { const k = `${r.reason}\u0000${r.in}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r.at); }
  const entries = [...groups].map(([k, ats]) => { const [reason, place] = k.split("\u0000"); return `${reason} at char${ats.length === 1 ? "" : "s"} ${ats.slice(0, 3).join(", ")}${ats.length > 3 ? ` and ${ats.length - 3} more` : ""} in ${place}`; });
  return entries.slice(0, 8).join("; ") + (entries.length > 8 ? `; and ${entries.length - 8} more` : "");
}
const countRedactions = (n) => `${n} redaction${n === 1 ? "" : "s"}`;

export { countRedactions };
