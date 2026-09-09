// Runtime interface translation for the Meera Edits renderer.
//
// The markup and the strings app.js / logic.js generate stay English. This
// module walks the DOM, looks every trimmed text node and every placeholder /
// title / aria-label attribute up in DICTIONARY and swaps the Hindi in, keeping
// the English in a WeakMap so switching back restores it. A MutationObserver
// picks up nodes app.js adds later (goal cards, progress rows, review cards).
//
// Dictionary keys may carry placeholders: `{0}` matches one run of non-space
// characters (a number, a time such as 0:43, a percentage); `{0+}` matches any
// run of text (a folder name, a path). Captured values are themselves looked
// up, so "Best moments, auto length, one file saved as trip.mp4." translates
// each part, and comma-separated lists are translated item by item.

const STORAGE_KEY = 'meera.uiLanguage';
const LANGUAGES = [['en', 'English'], ['hi', 'हिन्दी']];
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'PRE', 'CODE', 'TEXTAREA', 'NOSCRIPT', 'SVG', 'VIDEO']);
const SKIP_IDS = new Set(['uiLanguage']);
const ATTRIBUTES = ['placeholder', 'title', 'aria-label'];
const BLOCKED = 'script, style, pre, code, textarea, noscript, svg, video, [translate="no"], #uiLanguage';

// English → Hindi. Product names and formats (Meera Edits, Reel, MP4, GPU…)
// stay in Latin script.
export const DICTIONARY = {
  // ── Header ──────────────────────────────────────────────────────────────
  'Meera Edits': 'Meera Edits',
  'Offline AI video editor': 'ऑफ़लाइन AI वीडियो एडिटर',
  'Steps': 'चरण',
  'Start': 'शुरू',
  'Brief': 'ब्रीफ़',
  'Working': 'काम जारी',
  'Review': 'समीक्षा',
  'Done': 'पूर्ण',
  'Language': 'भाषा',
  'Checking': 'जाँच हो रही है',
  'Ready': 'तैयार',
  'Video engine missing': 'वीडियो इंजन नहीं मिला',
  'Not connected': 'कनेक्ट नहीं है',

  // ── 1 · Start ───────────────────────────────────────────────────────────
  'Drop a folder of clips': 'क्लिप का फ़ोल्डर यहाँ छोड़ें',
  'Meera looks through every clip on this PC, keeps the moments a viewer wants to see, never cuts a sentence in half, and renders the video. Nothing is uploaded.':
    'Meera इस PC पर हर क्लिप देखती है, वे पल रखती है जो दर्शक देखना चाहेंगे, किसी वाक्य को बीच में नहीं काटती, और वीडियो रेंडर करती है। कुछ भी अपलोड नहीं होता।',
  'Choose a folder': 'फ़ोल्डर चुनें',
  'Continue': 'आगे बढ़ें',
  'Continue without a folder': 'बिना फ़ोल्डर आगे बढ़ें',
  'Continue with {0+}': '{0} के साथ आगे बढ़ें',
  'Folder: {0+}': 'फ़ोल्डर: {0}',
  'Open a saved project': 'सहेजा हुआ प्रोजेक्ट खोलें',
  'Re-render a saved project with its exact cuts and settings.': 'सहेजे हुए प्रोजेक्ट को उसके सटीक कट और सेटिंग्स के साथ दोबारा रेंडर करें।',
  'Drag and drop needs the desktop app. Type the folder path on the next screen.': 'ड्रैग एंड ड्रॉप के लिए डेस्कटॉप ऐप चाहिए। अगली स्क्रीन पर फ़ोल्डर का पथ टाइप करें।',
  'Make a new video': 'नया वीडियो बनाएँ',
  'Later': 'बाद में',
  '{0} new clips landed in {1+} since your last video.': 'आपके पिछले वीडियो के बाद {1} में {0} नई क्लिप आई हैं।',
  '{0} new clip landed in {1+} since your last video.': 'आपके पिछले वीडियो के बाद {1} में {0} नई क्लिप आई है।',
  'Queue': 'कतार',
  '{0} folders': '{0} फ़ोल्डर',
  '{0} folder': '{0} फ़ोल्डर',
  'Add folders to edit one after another, overnight if you like. Each uses the settings on the next screen.':
    'एक के बाद एक संपादित करने के लिए फ़ोल्डर जोड़ें, चाहें तो रात भर चलने दें। हर फ़ोल्डर के लिए अगली स्क्रीन की सेटिंग्स इस्तेमाल होती हैं।',
  'Add a folder': 'फ़ोल्डर जोड़ें',
  'Run the queue': 'कतार चलाएँ',
  'Clear': 'साफ़ करें',
  'Remove': 'हटाएँ',
  '{0+} · editing': '{0} · संपादन जारी',
  '{0+} · failed': '{0} · विफल',
  'When new clips land in the chosen folder, Meera tells you and offers a fresh video.': 'जब चुने हुए फ़ोल्डर में नई क्लिप आती हैं, Meera आपको बताती है और नया वीडियो बनाने का सुझाव देती है।',
  'Watch the folder for new clips': 'नई क्लिप के लिए फ़ोल्डर पर नज़र रखें',
  'Unfinished job': 'अधूरा काम',
  'Resume': 'फिर से शुरू करें',
  'Dismiss': 'हटाएँ',
  'Analysis and finished clips are kept, so resuming is quick.': 'विश्लेषण और तैयार क्लिप सुरक्षित रहती हैं, इसलिए फिर से शुरू करना तेज़ है।',
  'Recent': 'हाल के',
  'Your last videos will appear here.': 'आपके पिछले वीडियो यहाँ दिखेंगे।',
  'Use this folder and output again': 'यह फ़ोल्डर और आउटपुट दोबारा इस्तेमाल करें',
  '{0+} · {1} · {2} clips': '{0} · {1} · {2} क्लिप',
  'What happens next': 'आगे क्या होगा',
  'Say what you are making and how long it should be.': 'बताएँ कि आप क्या बना रहे हैं और वीडियो कितना लंबा होना चाहिए।',
  'Every moment is scored offline and the best are picked.': 'हर पल को ऑफ़लाइन स्कोर दिया जाता है और सबसे अच्छे पल चुने जाते हैं।',
  'You review the picks: keep, trim, drop, or add one back.': 'आप चुने गए पलों की समीक्षा करते हैं: रखें, ट्रिम करें, हटाएँ या किसी को वापस जोड़ें।',
  'The video renders and lands next to your footage.': 'वीडियो रेंडर होकर आपकी फ़ुटेज के बगल में सहेज दिया जाता है।',
  'Works best with 10 to 500 clips from one day or trip. Phone, drone and action-cam footage can be mixed.':
    'एक दिन या एक यात्रा की 10 से 500 क्लिप के साथ सबसे अच्छा काम करता है। फ़ोन, ड्रोन और एक्शन-कैम की फ़ुटेज मिलाई जा सकती है।',

  // ── 2 · Brief ───────────────────────────────────────────────────────────
  'What are you making?': 'आप क्या बना रहे हैं?',
  'Or just describe it': 'या बस बताइए',
  'a 30 second reel of the beach parts with the kids, hindi captions, no music': 'उदाहरण (अंग्रेज़ी में): a 30 second reel of the beach parts with the kids, hindi captions, no music',
  'Apply': 'लागू करें',
  'Length, format, what to favour, captions and music are read from your words and set below. Nothing is sent anywhere.':
    'आपके शब्दों से लंबाई, फ़ॉर्मैट, किसे प्राथमिकता देनी है, कैप्शन और म्यूज़िक समझकर नीचे सेट कर दिए जाते हैं। कुछ भी कहीं नहीं भेजा जाता।',
  'Tell me the length, the format (Reel, full video), what to favour (beach, kids, food) and whether you want captions or music.':
    'मुझे लंबाई, फ़ॉर्मैट (Reel, पूरा वीडियो), किसे प्राथमिकता देनी है (समुद्र तट, बच्चे, खाना) और क्या आप कैप्शन या म्यूज़िक चाहते हैं, यह बताएँ।',
  'Understood: {0+}.': 'समझ गए: {0}।',
  'a Reel': 'एक Reel',
  'the full journey': 'पूरी यात्रा',
  'a quick draft': 'एक त्वरित ड्राफ़्ट',
  'an event video': 'एक इवेंट वीडियो',
  'a family video': 'एक पारिवारिक वीडियो',
  'a travel vlog': 'एक ट्रैवल व्लॉग',
  'a highlights video': 'एक हाइलाइट्स वीडियो',
  '{0} seconds': '{0} सेकंड',
  'about {0} seconds': 'लगभग {0} सेकंड',
  'about {0} minutes': 'लगभग {0} मिनट',
  'about {0} minute': 'लगभग {0} मिनट',
  'favouring {0+}': '{0} को प्राथमिकता',
  'people first': 'लोग पहले',
  'English captions': 'अंग्रेज़ी कैप्शन',
  '{0} captions': '{0} कैप्शन',
  'captions': 'कैप्शन',
  'no music': 'म्यूज़िक नहीं',
  'music throughout': 'पूरे समय म्यूज़िक',
  '{0} look': '{0} लुक',
  'stabilised': 'स्थिर किया गया',
  'under {0} MB': '{0} MB से कम',
  'Video type': 'वीडियो का प्रकार',
  'Best moments': 'बेहतरीन पल',
  'Travel vlog': 'ट्रैवल व्लॉग',
  'Family & friends': 'परिवार और दोस्त',
  'Event': 'इवेंट',
  'Full journey': 'पूरी यात्रा',
  'Reel / Short': 'Reel / Short',
  'Quick draft': 'त्वरित ड्राफ़्ट',
  'Picks the moments a viewer wants to see and sizes the video to your footage (about 12% of it).': 'वे पल चुनता है जो दर्शक देखना चाहेंगे और वीडियो की लंबाई आपकी फ़ुटेज के हिसाब से रखता है (उसका लगभग 12%)।',
  'Scenic, steady, well-lit moments, colour matched across cameras, about three minutes.': 'सुंदर, स्थिर और अच्छी रोशनी वाले पल, सभी कैमरों के रंग मिलाए हुए, लगभग तीन मिनट।',
  'People first: faces, laughter and speech count double, about two minutes.': 'लोग पहले: चेहरे, हँसी और बातचीत को दोगुना महत्व, लगभग दो मिनट।',
  'Keeps every video in shooting order and trims the whole thing to about four minutes.': 'हर वीडियो को शूटिंग के क्रम में रखता है और पूरे वीडियो को लगभग चार मिनट तक छाँटता है।',
  'Everything usable, in shooting order, no length limit.': 'जो भी उपयोगी है, शूटिंग के क्रम में, लंबाई की कोई सीमा नहीं।',
  'A vertical reel up to 60 seconds: best moment first, quick cuts at the peaks, music throughout, captions when there is speech.':
    '60 सेकंड तक की वर्टिकल Reel: सबसे अच्छा पल सबसे पहले, चरम क्षणों पर तेज़ कट, पूरे समय म्यूज़िक, बातचीत होने पर कैप्शन।',
  'A quick draft with the fastest settings and no AI pass.': 'सबसे तेज़ सेटिंग्स और बिना AI पास के एक त्वरित ड्राफ़्ट।',
  'Video length': 'वीडियो की लंबाई',
  'Auto (about 12% of the footage)': 'अपने-आप (फ़ुटेज का लगभग 12%)',
  '30 seconds': '30 सेकंड',
  '1 minute': '1 मिनट',
  '2 minutes': '2 मिनट',
  '3 minutes': '3 मिनट',
  '4 minutes': '4 मिनट',
  '5 minutes': '5 मिनट',
  '10 minutes': '10 मिनट',
  'Full journey (no limit)': 'पूरी यात्रा (कोई सीमा नहीं)',
  'Music': 'म्यूज़िक',
  'Only on quiet, scenic parts': 'केवल शांत, सुंदर दृश्यों पर',
  'Gentle music throughout': 'पूरे समय हल्का म्यूज़िक',
  'No music': 'म्यूज़िक नहीं',
  'Quality': 'क्वालिटी',
  '1080p (fastest)': '1080p (सबसे तेज़)',
  'Match the footage': 'फ़ुटेज के अनुसार',
  '1440p': '1440p',
  '4K (slowest)': '4K (सबसे धीमा)',
  'See every chosen moment with the reason it was picked before anything renders. Keep, trim, drop, or add back a skipped clip.':
    'रेंडर होने से पहले हर चुना हुआ पल और उसे चुनने का कारण देखें। रखें, ट्रिम करें, हटाएँ या छोड़ी गई क्लिप वापस जोड़ें।',
  'Review clips before rendering': 'रेंडर करने से पहले क्लिप की समीक्षा करें',
  'Speech is recognised on this PC and added as captions. Skipped automatically when there is no speech.': 'बातचीत इसी PC पर पहचानी जाती है और कैप्शन के रूप में जोड़ी जाती है। बातचीत न होने पर अपने-आप छोड़ दी जाती है।',
  'Captions from speech': 'बातचीत से कैप्शन',
  'Spoken language': 'बोली जाने वाली भाषा',
  'Detect automatically': 'अपने-आप पहचानें',
  'English': 'अंग्रेज़ी',
  'Hindi': 'हिन्दी',
  'Marathi': 'मराठी',
  'Gujarati': 'गुजराती',
  'Punjabi': 'पंजाबी',
  'Bengali': 'बांग्ला',
  'Tamil': 'तमिल',
  'Telugu': 'तेलुगु',
  'Urdu': 'उर्दू',
  'Spanish': 'स्पेनिश',
  'French': 'फ़्रेंच',
  'German': 'जर्मन',
  'Portuguese': 'पुर्तगाली',
  'Arabic': 'अरबी',
  'Chinese': 'चीनी',
  'Japanese': 'जापानी',
  'Whatever language is spoken, the captions come out in English.': 'जो भी भाषा बोली जाए, कैप्शन अंग्रेज़ी में बनते हैं।',
  'Translate captions to English': 'कैप्शन का अंग्रेज़ी में अनुवाद करें',
  'Caption look': 'कैप्शन का रूप',
  'Classic (bottom, outlined)': 'क्लासिक (नीचे, आउटलाइन के साथ)',
  'Social (big, centred, boxed)': 'सोशल (बड़ा, बीच में, बॉक्स में)',
  'Minimal (small, bottom)': 'मिनिमल (छोटा, नीचे)',
  'Each caption shows the spoken language with an English line under it.': 'हर कैप्शन में बोली गई भाषा और उसके नीचे एक अंग्रेज़ी पंक्ति दिखती है।',
  'Add an English line under each caption': 'हर कैप्शन के नीचे अंग्रेज़ी पंक्ति जोड़ें',
  'For vertical or square exports from landscape footage, crop to the subject instead of showing blurred bars.': 'लैंडस्केप फ़ुटेज से वर्टिकल या स्क्वेयर एक्सपोर्ट में, धुंधली पट्टियाँ दिखाने के बजाय विषय पर क्रॉप करें।',
  'Fill vertical frames with the subject': 'वर्टिकल फ़्रेम को विषय से भरें',
  'Render a fast, small preview of the cut first, then the full-quality video.': 'पहले कट का तेज़, छोटा प्रीव्यू रेंडर करें, फिर पूरी क्वालिटी का वीडियो।',
  'Quick preview before the full render': 'पूरे रेंडर से पहले त्वरित प्रीव्यू',
  'Advanced settings': 'उन्नत सेटिंग्स',

  // Advanced · Selection
  'Selection': 'चयन',
  'Speed vs quality': 'गति बनाम क्वालिटी',
  'Balanced': 'संतुलित',
  'Turbo (no AI pass)': 'टर्बो (AI पास नहीं)',
  'Best quality (slow)': 'सर्वोत्तम क्वालिटी (धीमा)',
  'AI model': 'AI मॉडल',
  'Understands good shots and people (recommended)': 'अच्छे शॉट और लोगों को समझता है (अनुशंसित)',
  'Faster, recognises objects only': 'तेज़, केवल वस्तुएँ पहचानता है',
  'Story arc opens on the strongest moment, builds up, and ends on the runner-up.': 'स्टोरी आर्क सबसे मज़बूत पल से शुरू होता है, धीरे-धीरे बढ़ता है और दूसरे सबसे अच्छे पल पर समाप्त होता है।',
  'Order': 'क्रम',
  'As the video type decides': 'जैसा वीडियो का प्रकार तय करे',
  'Shooting order': 'शूटिंग का क्रम',
  'Strongest moment first': 'सबसे मज़बूत पल पहले',
  'Story arc (build up)': 'स्टोरी आर्क (क्रमिक उभार)',
  'Moments scoring below this are skipped. Lower it if too little footage is kept.': 'इससे कम स्कोर वाले पल छोड़ दिए जाते हैं। यदि बहुत कम फ़ुटेज रखी जा रही हो तो इसे घटाएँ।',
  'Quality bar (0-1)': 'क्वालिटी सीमा (0-1)',
  'Longest single moment taken from a long video. Short clips are used whole.': 'लंबे वीडियो से लिया जाने वाला सबसे लंबा एक पल। छोटी क्लिप पूरी इस्तेमाल होती हैं।',
  'Scan window (seconds)': 'स्कैन विंडो (सेकंड)',
  'Length of each beat in a Reel. Speech may run longer to finish a sentence.': 'Reel में हर बीट की लंबाई। वाक्य पूरा करने के लिए बातचीत थोड़ी लंबी चल सकती है।',
  'Reel beat (seconds)': 'Reel बीट (सेकंड)',
  'How many moments of the same scene may appear.': 'एक ही दृश्य के कितने पल दिखाई दे सकते हैं।',
  'Max repeats of a scene': 'एक दृश्य की अधिकतम पुनरावृत्ति',
  'Skip blurry, dark or shaky clips': 'धुंधली, अँधेरी या हिलती क्लिप छोड़ें',
  'Avoid repeated scenes': 'दोहराए गए दृश्यों से बचें',
  'Include subfolders': 'सब-फ़ोल्डर शामिल करें',
  'Among repeated takes of the same scene, keeps the most typical, best-framed shot.': 'एक ही दृश्य के दोहराए गए टेक में से सबसे प्रतिनिधि, सबसे अच्छे फ़्रेम वाला शॉट रखता है।',
  'Keep the best of repeated takes': 'दोहराए गए टेक में से सबसे अच्छा रखें',
  'Favours clips with a stand-out sound: a laugh, cheer or splash.': 'ऐसी क्लिप को प्राथमिकता देता है जिनमें कोई खास आवाज़ हो: हँसी, जयकार या छपाक।',
  'Favour exciting moments': 'रोमांचक पलों को प्राथमिकता दें',
  'Journey cuts only: reserve a moment from every video.': 'केवल यात्रा कट के लिए: हर वीडियो से एक पल सुरक्षित रखें।',
  'Every video gets a moment (journey cuts)': 'हर वीडियो को एक पल मिले (यात्रा कट)',
  'Starts candidate moments where the picture actually changes. Decodes every frame, so analysis takes about three times longer.':
    'संभावित पलों की शुरुआत वहाँ करता है जहाँ तस्वीर सच में बदलती है। हर फ़्रेम डिकोड होता है, इसलिए विश्लेषण में लगभग तीन गुना समय लगता है।',
  'Cut on scene changes (slower)': 'दृश्य बदलने पर कट करें (धीमा)',
  'Journey clip (seconds)': 'यात्रा क्लिप (सेकंड)',
  'How many clips get their cut moved to the end of a sentence (costly on huge folders).': 'कितनी क्लिप का कट वाक्य के अंत तक खिसकाया जाए (बहुत बड़े फ़ोल्डर पर समय लेता है)।',
  'Sentence checks (clips)': 'वाक्य जाँच (क्लिप)',

  // Advanced · Look
  'Look': 'लुक',
  'Add a recap intro': 'रीकैप इंट्रो जोड़ें',
  'Smooth transitions': 'स्मूद ट्रांज़िशन',
  'Colour-matches clips from different cameras toward one consistent look.': 'अलग-अलग कैमरों की क्लिप के रंग मिलाकर एक समान लुक देता है।',
  'Colour-match cameras': 'कैमरों के रंग मिलाएँ',
  'Subtle slow push-in on long scenic shots.': 'लंबे सुंदर दृश्यों पर हल्का धीमा ज़ूम-इन।',
  'Subtle push-in on static shots': 'स्थिर शॉट पर हल्का ज़ूम-इन',
  'Detects footage shot upside-down and flips it. Off by default because it can misread blue objects as sky.': 'उल्टी शूट हुई फ़ुटेज पहचानकर उसे सीधा करता है। डिफ़ॉल्ट रूप से बंद, क्योंकि यह नीली वस्तुओं को आकाश समझ सकता है।',
  'Fix upside-down clips': 'उल्टी क्लिप सीधी करें',
  'A short title (the scene: Beach, Mountains, Food) fades in at the start of each chapter.': 'हर अध्याय की शुरुआत में एक छोटा शीर्षक (दृश्य: समुद्र तट, पहाड़, खाना) फ़ेड-इन होता है।',
  'Chapter title cards': 'अध्याय शीर्षक कार्ड',
  'A gentle grade applied to every clip after camera matching.': 'कैमरा मिलान के बाद हर क्लिप पर लगाया जाने वाला हल्का कलर ग्रेड।',
  'Colour look': 'रंग का लुक',
  'As shot': 'जैसा शूट हुआ',
  'Warm': 'वॉर्म',
  'Cool': 'कूल',
  'Film': 'फ़िल्म',
  'Vivid': 'विविड',
  'Black and white': 'ब्लैक एंड व्हाइट',
  'warm': 'वॉर्म',
  'film': 'फ़िल्म',
  'vivid': 'विविड',
  'mono': 'मोनो',
  'Recap length (seconds)': 'रीकैप की लंबाई (सेकंड)',
  'Transition (seconds)': 'ट्रांज़िशन (सेकंड)',
  'Transition style': 'ट्रांज़िशन शैली',
  'Crossfade': 'क्रॉसफ़ेड',
  'Dip to black': 'काले में डिप',
  'Dip to white': 'सफ़ेद में डिप',
  'Wipe left': 'बाएँ वाइप',
  'Smooth slide': 'स्मूद स्लाइड',
  'Overlay text': 'ओवरले टेक्स्ट',
  'Like | Subscribe | Share': 'लाइक | सब्सक्राइब | शेयर',
  'Overlay style': 'ओवरले शैली',
  'Minimal': 'मिनिमल',
  'Elegant serif': 'एलिगेंट सेरिफ़',
  'Bold social caption': 'बोल्ड सोशल कैप्शन',
  'Lower third': 'लोअर थर्ड',
  'Boxed colour plate': 'बॉक्स्ड कलर प्लेट',
  'Font': 'फ़ॉन्ट',
  'Auto (match style)': 'अपने-आप (शैली के अनुसार)',
  'Segoe UI': 'Segoe UI',
  'Calibri': 'Calibri',
  'Georgia': 'Georgia',
  'Times New Roman': 'Times New Roman',
  'Bahnschrift': 'Bahnschrift',
  'Impact': 'Impact',
  'Verdana': 'Verdana',
  'Position': 'स्थिति',
  'Bottom': 'नीचे',
  'Center': 'बीच में',
  'Top': 'ऊपर',
  'Animation': 'एनिमेशन',
  'Fade in / out': 'फ़ेड इन / आउट',
  'Slide up': 'ऊपर स्लाइड',
  'Instant': 'तुरंत',
  'Accent colour': 'एक्सेंट रंग',
  'Overlay every (seconds)': 'ओवरले हर (सेकंड)',
  'Overlay shows for (seconds)': 'ओवरले दिखने की अवधि (सेकंड)',

  // Advanced · Sound
  'Sound': 'ध्वनि',
  'Finish sentences before cutting': 'कट से पहले वाक्य पूरा करें',
  'Clean up voices': 'आवाज़ें साफ़ करें',
  'Even out loudness': 'आवाज़ का स्तर बराबर करें',
  'Cuts low-frequency wind roar common on action-cam and drone audio.': 'एक्शन-कैम और ड्रोन ऑडियो में आम कम-आवृत्ति वाली हवा की गर्जना कम करता है।',
  'Reduce wind noise': 'हवा का शोर कम करें',
  'Neural noise removal tuned for voices. Off by default because it also strips music and ambience.': 'आवाज़ों के लिए ट्यून किया गया न्यूरल शोर निवारण। डिफ़ॉल्ट रूप से बंद, क्योंकि यह म्यूज़िक और परिवेश की ध्वनि भी हटा देता है।',
  'Neural voice denoise (removes background sound)': 'न्यूरल वॉइस डीनॉइज़ (पृष्ठभूमि की ध्वनि हटाता है)',
  'Smooths camera shake on handheld clips (two passes per shaky clip, so those clips render about twice as slowly). Steady clips are left alone.':
    'हाथ से शूट की गई क्लिप का कंपन कम करता है (हर हिलती क्लिप पर दो पास, इसलिए वे क्लिप लगभग दोगुने समय में रेंडर होती हैं)। स्थिर क्लिप को छुआ नहीं जाता।',
  'Stabilise shaky clips (slower)': 'हिलती क्लिप स्थिर करें (धीमा)',
  'Denoise strength': 'डीनॉइज़ की तीव्रता',
  'Lower keeps more ambience and music; higher removes more noise.': 'कम रखने पर परिवेश की ध्वनि और म्यूज़िक ज़्यादा बचता है; ज़्यादा रखने पर शोर ज़्यादा हटता है।',
  'When you supply a music file for a Reel, cuts are nudged onto the beat.': 'जब आप Reel के लिए म्यूज़िक फ़ाइल देते हैं, कट बीट पर बैठाए जाते हैं।',
  'Cut Reels to the beat of my music': 'Reel को मेरे म्यूज़िक की बीट पर काटें',
  'Paints captions permanently into the picture. Useful for feeds that autoplay muted.': 'कैप्शन को स्थायी रूप से तस्वीर में जोड़ता है। म्यूट पर ऑटोप्ले होने वाली फ़ीड के लिए उपयोगी।',
  'Burn captions into the picture': 'कैप्शन तस्वीर में स्थायी रूप से जोड़ें',
  'Puts a switchable subtitle track inside the video file.': 'वीडियो फ़ाइल में चालू/बंद किया जा सकने वाला सबटाइटल ट्रैक जोड़ता है।',
  'Embed a subtitle track': 'सबटाइटल ट्रैक एम्बेड करें',
  'Off by default so a normal run never touches the internet. When on, a public-domain track is fetched from Internet Archive; offline, the generated music is used.':
    'डिफ़ॉल्ट रूप से बंद, ताकि सामान्य रन कभी इंटरनेट का उपयोग न करे। चालू होने पर Internet Archive से एक पब्लिक-डोमेन ट्रैक लाया जाता है; ऑफ़लाइन होने पर जनरेट किया गया म्यूज़िक इस्तेमाल होता है।',
  'Fetch a free music track online': 'ऑनलाइन मुफ़्त म्यूज़िक ट्रैक लाएँ',

  // Advanced · Output
  'Output': 'आउटपुट',
  'Output package': 'आउटपुट पैकेज',
  'Full video': 'पूरा वीडियो',
  'Full + Reel + Square': 'पूरा + Reel + स्क्वेयर',
  'Social promo pack': 'सोशल प्रोमो पैक',
  'Teaser only': 'केवल टीज़र',
  'Reel only (9:16 vertical)': 'केवल Reel (9:16 वर्टिकल)',
  'Reel + Instagram 4:5 post': 'Reel + Instagram 4:5 पोस्ट',
  'Frame': 'फ़्रेम',
  'Auto': 'अपने-आप',
  'Landscape': 'लैंडस्केप',
  'Portrait': 'पोर्ट्रेट',
  'Square': 'स्क्वेयर',
  'Portrait 4:5 (Instagram feed)': 'पोर्ट्रेट 4:5 (Instagram फ़ीड)',
  'Manual size': 'मैन्युअल आकार',
  'Fit (without smart reframe)': 'फ़िट (स्मार्ट रीफ़्रेम के बिना)',
  'Blurred fill': 'धुंधला भराव',
  'Padding': 'पैडिंग',
  'Centre crop': 'बीच से क्रॉप',
  'The finished file is re-encoded to fit under this size when it comes out larger.': 'यदि तैयार फ़ाइल इससे बड़ी बनती है तो उसे इस आकार के भीतर लाने के लिए दोबारा एन्कोड किया जाता है।',
  'Keep the file under': 'फ़ाइल इससे छोटी रखें',
  'No limit (best quality)': 'कोई सीमा नहीं (सर्वोत्तम क्वालिटी)',
  '16 MB (WhatsApp)': '16 MB (WhatsApp)',
  '25 MB (email)': '25 MB (ईमेल)',
  '50 MB': '50 MB',
  '100 MB': '100 MB',
  'Full video (16:9)': 'पूरा वीडियो (16:9)',
  'Reel (9:16)': 'Reel (9:16)',
  'Square (1:1)': 'स्क्वेयर (1:1)',
  '1080x1350 portrait for the Instagram feed, cut like a Reel.': 'Instagram फ़ीड के लिए 1080x1350 पोर्ट्रेट, Reel की तरह कटा हुआ।',
  'Instagram post (4:5)': 'Instagram पोस्ट (4:5)',
  'Teaser': 'टीज़र',
  'B-roll compilation': 'B-roll संकलन',
  'Reels never exceed 60 seconds.': 'Reel कभी 60 सेकंड से लंबी नहीं होती।',
  'Reel length (seconds)': 'Reel की लंबाई (सेकंड)',
  'Teaser length (seconds)': 'टीज़र की लंबाई (सेकंड)',
  'B-roll length (seconds)': 'B-roll की लंबाई (सेकंड)',
  '1920x1080': '1920x1080',
  '1080x1920': '1080x1920',
  '1280x720': '1280x720',
  '1080x1080': '1080x1080',
  '1080x1350 (4:5)': '1080x1350 (4:5)',
  'Frames per second': 'फ़्रेम प्रति सेकंड',

  // Advanced · Performance
  'Performance': 'परफ़ॉर्मेंस',
  'Graphics card': 'ग्राफ़िक्स कार्ड',
  'Use it when available': 'उपलब्ध होने पर इस्तेमाल करें',
  'Always try the GPU': 'हमेशा GPU आज़माएँ',
  'CPU only': 'केवल CPU',
  'Plan only, do not render': 'केवल योजना बनाएँ, रेंडर न करें',
  'Skip audio scoring': 'ऑडियो स्कोरिंग छोड़ें',
  'Keep temporary files': 'अस्थायी फ़ाइलें रखें',

  // Launch card
  'Your footage': 'आपकी फ़ुटेज',
  'Folder': 'फ़ोल्डर',
  'C:\\Users\\you\\Videos\\trip': 'C:\\Users\\you\\Videos\\trip',
  'Browse': 'ब्राउज़ करें',
  'Save the video as': 'वीडियो इस नाम से सहेजें',
  'Next to the footage': 'फ़ुटेज के बगल में',
  'Save': 'सहेजें',
  'Saved': 'सहेजा गया',
  'Music file (optional)': 'म्यूज़िक फ़ाइल (वैकल्पिक)',
  'Generated music is used otherwise': 'अन्यथा जनरेट किया गया म्यूज़िक इस्तेमाल होता है',
  'Make my video': 'मेरा वीडियो बनाएँ',
  'Back': 'वापस',
  // The contract line: "<type>, <length>, <files> saved as <name>[, with a review before rendering]."
  '{0+}, {1+}, {2+} saved as {3+}, with a review before rendering.': '{0}, {1}, {2} — {3} नाम से सहेजी जाएगी, रेंडर से पहले समीक्षा के साथ।',
  '{0+}, {1+}, {2+} saved as {3+}.': '{0}, {1}, {2} — {3} नाम से सहेजी जाएगी।',
  'auto length': 'अपने-आप लंबाई',
  'full journey': 'पूरी यात्रा',
  'about {0} long': 'लगभग {0} लंबा',
  'one file': 'एक फ़ाइल',
  '{0} files': '{0} फ़ाइलें',
  'a file next to your footage': 'फ़ुटेज के बगल में एक फ़ाइल',

  // ── 3 · Working ─────────────────────────────────────────────────────────
  'Starting': 'शुरू हो रहा है',
  'Stopping': 'रोका जा रहा है',
  'estimating time': 'समय का अनुमान लगाया जा रहा है',
  'finishing the current step': 'वर्तमान चरण पूरा किया जा रहा है',
  'under a minute left': 'एक मिनट से कम बाकी',
  'about {0} min left': 'लगभग {0} मिनट बाकी',
  'about {0} h left': 'लगभग {0} घंटे बाकी',
  'Watch the quick 480p preview while the full render continues.': 'पूरा रेंडर चलते हुए 480p का त्वरित प्रीव्यू देखें।',
  'Open quick preview': 'त्वरित प्रीव्यू खोलें',
  'Stop now. Finished clips are kept for next time.': 'अभी रोकें। तैयार क्लिप अगली बार के लिए सुरक्षित रहती हैं।',
  'Stop': 'रोकें',
  'Stages': 'चरण',
  '{0} stages': '{0} चरण',
  '{0} stage': '{0} चरण',
  'Details': 'विवरण',
  'This run': 'यह रन',
  'Length': 'लंबाई',
  'Saves as': 'इस नाम से सहेजेगा',
  'Captions': 'कैप्शन',
  'Review first': 'पहले समीक्षा',
  'None': 'कोई नहीं',
  'Throughout': 'पूरे समय',
  'Quiet parts only': 'केवल शांत हिस्सों में',
  'English, translated from speech': 'अंग्रेज़ी, बातचीत से अनुवादित',
  'When there is {0} speech': 'जब {0} में बातचीत हो',
  'When there is speech': 'जब बातचीत हो',
  'Off': 'बंद',
  'Yes': 'हाँ',
  'No': 'नहीं',
  'Rendering your cut': 'आपका कट रेंडर हो रहा है',
  'Rendering the automatic cut': 'स्वचालित कट रेंडर हो रहा है',
  // Stage sentences (logic.js STAGE_WORDS); "{0}" / "({0+})" variants are added below.
  'Looking through your folder': 'आपका फ़ोल्डर देखा जा रहा है',
  'Finding the best moments': 'सबसे अच्छे पल खोजे जा रहे हैं',
  'Waiting for your review': 'आपकी समीक्षा की प्रतीक्षा है',
  'Making a quick preview': 'त्वरित प्रीव्यू बनाया जा रहा है',
  'Rendering clips': 'क्लिप रेंडर हो रही हैं',
  'Blending the cuts': 'कट मिलाए जा रहे हैं',
  'Mixing the music': 'म्यूज़िक मिक्स हो रहा है',
  'Finishing the file': 'फ़ाइल पूरी की जा रही है',
  'Exporting': 'एक्सपोर्ट हो रहा है',
  // Stage rows (labels and details come from the pipeline).
  'Progress': 'प्रगति',
  'Scanning': 'स्कैन हो रहा है',
  'Analysis': 'विश्लेषण',
  'Timeline Edit': 'टाइमलाइन संपादन',
  'Quick preview': 'त्वरित प्रीव्यू',
  'Transitions': 'ट्रांज़िशन',
  'Audio mix': 'ऑडियो मिक्स',
  'Finalizing': 'अंतिम रूप दिया जा रहा है',
  'Variants': 'वेरिएंट',
  'Assembly': 'असेंबली',
  'reading folder': 'फ़ोल्डर पढ़ा जा रहा है',
  '{0} videos found': '{0} वीडियो मिले',
  'scoring footage': 'फ़ुटेज को स्कोर दिया जा रहा है',
  '{0} candidates scored': '{0} उम्मीदवार पल स्कोर हुए',
  'saved project, analysis skipped': 'सहेजा हुआ प्रोजेक्ट, विश्लेषण छोड़ा गया',
  'waiting for user edits': 'आपके संपादन की प्रतीक्षा',
  'rendering a small preview': 'छोटा प्रीव्यू रेंडर हो रहा है',
  'preview ready': 'प्रीव्यू तैयार',
  'skipped': 'छोड़ा गया',
  '{0}/{1} clips': '{0}/{1} क्लिप',
  'single pass {0} clips': 'सिंगल पास {0} क्लिप',
  'batching {0} clips': '{0} क्लिप बैच हो रही हैं',
  'pass {0} batch {1}': 'पास {0} बैच {1}',
  'joining clips': 'क्लिप जोड़ी जा रही हैं',
  'joined clips': 'क्लिप जोड़ी गईं',
  'assembled': 'असेंबल हुआ',
  'music mixed': 'म्यूज़िक मिक्स हुआ',
  'preparing captions and overlays': 'कैप्शन और ओवरले तैयार हो रहे हैं',
  'verifying output': 'आउटपुट की जाँच हो रही है',
  'verified': 'जाँच पूरी',
  'edit complete': 'संपादन पूरा',
  'scoring for {0} variants': '{0} वेरिएंट के लिए स्कोरिंग',
  '{0} complete': '{0} पूरा',

  // ── 4 · Review ──────────────────────────────────────────────────────────
  'Draft timeline': 'ड्राफ़्ट टाइमलाइन',
  '{0} clips · {1}': '{0} क्लिप · {1}',
  '{0} clip · {1}': '{0} क्लिप · {1}',
  'Click a clip to preview, trim or fix its words. Drag to reorder. Arrow keys move, Delete drops or restores, Enter opens, Ctrl+Z undoes.':
    'प्रीव्यू, ट्रिम या शब्द सुधारने के लिए क्लिप पर क्लिक करें। क्रम बदलने के लिए खींचें। ऐरो कुंजियाँ चलाती हैं, Delete हटाता या वापस लाता है, Enter खोलता है, Ctrl+Z पूर्ववत करता है।',
  'Undo the last change (Ctrl+Z)': 'पिछला बदलाव पूर्ववत करें (Ctrl+Z)',
  'Undo': 'पूर्ववत',
  'Skip review': 'समीक्षा छोड़ें',
  'Render the video': 'वीडियो रेंडर करें',
  'Preparing clips for review': 'समीक्षा के लिए क्लिप तैयार हो रही हैं',
  'No clips were available for review. Skip review to render the automatic cut, or lower the quality bar in Advanced settings.':
    'समीक्षा के लिए कोई क्लिप उपलब्ध नहीं थी। स्वचालित कट रेंडर करने के लिए समीक्षा छोड़ें, या उन्नत सेटिंग्स में क्वालिटी सीमा घटाएँ।',
  'Opening hook': 'शुरुआती हुक',
  'Closer': 'समापन',
  'Recap': 'रीकैप',
  'Added back': 'वापस जोड़ा गया',
  'Dropped · click to restore': 'हटाया गया · वापस लाने के लिए क्लिक करें',
  'Strong pick': 'मज़बूत चयन',
  'Good pick': 'अच्छा चयन',
  'Uncertain': 'अनिश्चित',
  'clip': 'क्लिप',
  'Clip': 'क्लिप',
  'Scenes': 'दृश्य',
  'All ({0})': 'सभी ({0})',
  'Skipped clips': 'छोड़ी गई क्लिप',
  '{0} Skipped clips ({1}) · why each was left out': '{0} छोड़ी गई क्लिप ({1}) · हर एक क्यों छोड़ी गई',
  'Add this clip back into the video': 'इस क्लिप को वीडियो में वापस जोड़ें',
  'Skipped: {0+}': 'छोड़ी गई: {0}',
  'not chosen': 'नहीं चुनी गई',
  'unusable footage': 'अनुपयोगी फ़ुटेज',
  'too shaky': 'बहुत हिलती हुई',
  'too blurry': 'बहुत धुंधली',
  'this video already has its best moments': 'इस वीडियो के सबसे अच्छे पल पहले ही लिए जा चुके हैं',
  'part of a kept moment': 'रखे गए पल का हिस्सा',
  'no room in the target length': 'लक्ष्य लंबाई में जगह नहीं',
  'looks like a kept clip': 'रखी गई क्लिप जैसी दिखती है',
  'below the quality bar': 'क्वालिटी सीमा से नीचे',
  'Scored': 'स्कोर',
  'against': 'बनाम',
  'for the clips that were kept': 'रखी गई क्लिप के मुकाबले',
  'for the clips that were kept.': 'रखी गई क्लिप के मुकाबले।',
  '; the AI rated the shot {0}.': '; AI ने इस शॉट को {0} आँका।',
  '+ Add back': '+ वापस जोड़ें',

  // ── 5 · Done ────────────────────────────────────────────────────────────
  'Your video is ready': 'आपका वीडियो तैयार है',
  'Plan finished': 'योजना पूरी हुई',
  '{0} clips · {1} · {2} files · {3+}': '{0} क्लिप · {1} · {2} फ़ाइलें · {3}',
  '{0} clips · {1} · {2+}': '{0} क्लिप · {1} · {2}',
  'Nothing was rendered because "Plan only" is on. Turn it off in Advanced settings to make the video.': 'कुछ भी रेंडर नहीं हुआ क्योंकि "केवल योजना" चालू है। वीडियो बनाने के लिए इसे उन्नत सेटिंग्स में बंद करें।',
  'Open video': 'वीडियो खोलें',
  'Show folder': 'फ़ोल्डर दिखाएँ',
  'Make a Reel from this footage': 'इस फ़ुटेज से Reel बनाएँ',
  'Save these exact cuts and settings to re-render later.': 'बाद में दोबारा रेंडर करने के लिए ये सटीक कट और सेटिंग्स सहेजें।',
  'Save project': 'प्रोजेक्ट सहेजें',
  'Change settings': 'सेटिंग्स बदलें',
  'Start another': 'एक और शुरू करें',
  'Clips in the video': 'वीडियो में शामिल क्लिप',
  '{0} clips': '{0} क्लिप',
  '{0} clip': '{0} क्लिप',
  '#': '#',
  'Source': 'स्रोत',
  'In': 'इन',
  'Why': 'कारण',
  'Score': 'स्कोर',
  'No clips yet.': 'अभी कोई क्लिप नहीं।',
  'No clips.': 'कोई क्लिप नहीं।',
  'Ready to post': 'पोस्ट करने के लिए तैयार',
  'offline': 'ऑफ़लाइन',
  'Title': 'शीर्षक',
  'Description': 'विवरण',
  'Hashtags': 'हैशटैग',
  'Copy': 'कॉपी करें',
  'Copied': 'कॉपी हो गया',
  'Learned from {0} of your choices. Fewer clips like the ones you dropped next time.': 'आपके {0} चुनावों से सीखा गया। अगली बार आपके हटाए गए जैसी क्लिप कम होंगी।',
  'Review a few edits and Meera learns what you tend to keep.': 'कुछ संपादनों की समीक्षा करें और Meera सीख लेगी कि आप क्या रखना पसंद करते हैं।',

  // ── Stopped / failed ────────────────────────────────────────────────────
  'Stopped': 'रोका गया',
  'Finished clips are kept, so running again picks up where this left off.': 'तैयार क्लिप सुरक्षित हैं, इसलिए दोबारा चलाने पर काम वहीं से आगे बढ़ेगा।',
  'Something went wrong': 'कुछ गड़बड़ हो गई',
  'The job failed.': 'काम विफल हो गया।',
  'Could not start': 'शुरू नहीं हो सका',
  'The job could not be started.': 'काम शुरू नहीं किया जा सका।',
  'Request failed': 'अनुरोध विफल',
  'Back to settings': 'सेटिंग्स पर वापस',
  'Start over': 'फिर से शुरू करें',

  // ── Trim dialog ─────────────────────────────────────────────────────────
  'Trim clip': 'क्लिप ट्रिम करें',
  'Close': 'बंद करें',
  'Preparing preview': 'प्रीव्यू तैयार हो रहा है',
  'Preview unavailable for this clip.': 'इस क्लिप के लिए प्रीव्यू उपलब्ध नहीं है।',
  'Preview unavailable.': 'प्रीव्यू उपलब्ध नहीं।',
  'This clip could not be previewed. Trim values can still be edited with the sliders.': 'इस क्लिप का प्रीव्यू नहीं हो सका। ट्रिम मान अभी भी स्लाइडर से बदले जा सकते हैं।',
  'Play / Pause': 'चलाएँ / रोकें',
  'Set in point': 'इन पॉइंट सेट करें',
  'Set out point': 'आउट पॉइंट सेट करें',
  'I': 'I',
  'O': 'O',
  'Drop clip': 'क्लिप हटाएँ',
  'Restore clip': 'क्लिप वापस लाएँ',
  'Out': 'आउट',
  'Why it was picked': 'क्यों चुनी गई',
  'Status': 'स्थिति',
  'In the video': 'वीडियो में',
  'Dropped from the video': 'वीडियो से हटाई गई',
  'Spoken words': 'बोले गए शब्द',
  'Fix any word here; the captions use your text.': 'यहाँ कोई भी शब्द सुधारें; कैप्शन आपका टेक्स्ट इस्तेमाल करते हैं।',
  'No speech was recognised in this clip.': 'इस क्लिप में कोई बातचीत नहीं पहचानी गई।',
  'Space play · I/O set in/out · ←/→ step (Shift = fine) · Del drop · Enter done · Esc close': 'Space चलाएँ · I/O इन/आउट सेट · ←/→ कदम (Shift = सूक्ष्म) · Del हटाएँ · Enter पूर्ण · Esc बंद',
  'Cancel': 'रद्द करें',

  // ── First-run tour ──────────────────────────────────────────────────────
  '{0} of {1}': '{1} में से {0}',
  'Drop a folder, get a video': 'फ़ोल्डर छोड़ें, वीडियो पाएँ',
  'Point Meera at the folder your camera or phone dumped its clips into. Every clip is scored on this PC and the best moments are picked. Nothing is uploaded.':
    'Meera को उस फ़ोल्डर की ओर ले जाएँ जिसमें आपके कैमरे या फ़ोन ने क्लिप डाली हैं। हर क्लिप को इसी PC पर स्कोर दिया जाता है और सबसे अच्छे पल चुने जाते हैं। कुछ भी अपलोड नहीं होता।',
  'Say what you are making': 'बताएँ कि आप क्या बना रहे हैं',
  'Pick a video type or just describe it in words: "a 30 second reel of the beach parts with the kids, hindi captions". Length, format, scenes and captions are set for you.':
    'वीडियो का प्रकार चुनें या बस शब्दों में बताएँ: "a 30 second reel of the beach parts with the kids, hindi captions"। लंबाई, फ़ॉर्मैट, दृश्य और कैप्शन आपके लिए सेट हो जाते हैं।',
  'Review, then render': 'समीक्षा करें, फिर रेंडर',
  'Before anything renders you see every chosen clip with the reason it was picked. Trim, drop, drag to reorder, fix the spoken words, or add back a skipped clip. Then press Render.':
    'रेंडर होने से पहले आप हर चुनी हुई क्लिप और उसे चुनने का कारण देखते हैं। ट्रिम करें, हटाएँ, क्रम बदलने के लिए खींचें, बोले गए शब्द सुधारें, या छोड़ी गई क्लिप वापस जोड़ें। फिर रेंडर दबाएँ।',
  'Skip': 'छोड़ें',
  'Next': 'अगला',

  // ── Scene tags (filter chips, brief summary, tags badge) ────────────────
  'beach': 'समुद्र तट', 'ocean': 'समुद्र', 'lake': 'झील', 'river': 'नदी', 'waterfall': 'झरना',
  'mountains': 'पहाड़', 'forest': 'जंगल', 'desert': 'रेगिस्तान', 'snow': 'बर्फ़', 'countryside': 'ग्रामीण इलाक़ा',
  'city': 'शहर', 'skyline': 'स्काईलाइन', 'village': 'गाँव', 'road': 'सड़क', 'market': 'बाज़ार',
  'temple': 'मंदिर', 'monument': 'स्मारक', 'garden': 'बाग़', 'indoors': 'घर के अंदर', 'restaurant': 'रेस्तराँ',
  'hotel': 'होटल', 'airport': 'हवाई अड्डा', 'train': 'ट्रेन', 'sunset': 'सूर्यास्त', 'night': 'रात',
  'aerial': 'हवाई दृश्य', 'boat': 'नाव', 'swimming': 'तैराकी', 'hiking': 'ट्रेकिंग', 'sports': 'खेल',
  'cycling': 'साइकिलिंग', 'food': 'खाना', 'party': 'पार्टी', 'wedding': 'शादी', 'birthday': 'जन्मदिन',
  'kids': 'बच्चे', 'dog': 'कुत्ता', 'cat': 'बिल्ली', 'wildlife': 'वन्यजीव', 'concert': 'कॉन्सर्ट',
  'campfire': 'कैम्पफ़ायर', 'selfie': 'सेल्फ़ी', 'group': 'समूह', 'shopping': 'शॉपिंग', 'driving': 'ड्राइविंग',
  'screen': 'स्क्रीन',
  // Lower-case language names as the brief summary prints them ("hindi captions").
  'english': 'अंग्रेज़ी', 'hindi': 'हिन्दी', 'marathi': 'मराठी', 'gujarati': 'गुजराती', 'punjabi': 'पंजाबी',
  'bengali': 'बांग्ला', 'tamil': 'तमिल', 'telugu': 'तेलुगु', 'urdu': 'उर्दू', 'spanish': 'स्पेनिश',
  'french': 'फ़्रेंच', 'german': 'जर्मन', 'portuguese': 'पुर्तगाली', 'arabic': 'अरबी', 'chinese': 'चीनी', 'japanese': 'जापानी',

  // Generic shapes, tried last: "0:04 · Strong pick", "beach (4)".
  '{0} · {1+}': '{0} · {1}',
  '{0} ({1})': '{0} ({1})'
};

// Stage sentences carry a counter ("Finding the best moments 12/40") or a
// bracketed detail ("Rendering clips (joining clips)").
for (const stage of ['Looking through your folder', 'Finding the best moments', 'Waiting for your review', 'Making a quick preview', 'Rendering clips', 'Blending the cuts', 'Mixing the music', 'Finishing the file', 'Exporting', 'Working', 'Scanning', 'Analysis', 'Transitions', 'Audio mix', 'Finalizing', 'Variants', 'Assembly', 'Quick preview', 'Timeline Edit']) {
  const hindi = DICTIONARY[stage];
  if (!hindi) continue;
  DICTIONARY[`${stage} {0}`] = `${hindi} {0}`;
  DICTIONARY[`${stage} ({0+})`] = `${hindi} ({0})`;
}
// "The edit of <folder> failed[ on <date>]. Its settings are saved."
for (const [status, hindi] of [['failed', 'विफल हो गया'], ['was stopped', 'रोका गया'], ['was interrupted', 'बाधित हुआ']]) {
  DICTIONARY[`The edit of {0+} ${status} on {1+}. Its settings are saved.`] = `{1} को {0} का संपादन ${hindi}। इसकी सेटिंग्स सहेजी हुई हैं।`;
  DICTIONARY[`The edit of {0+} ${status}. Its settings are saved.`] = `{0} का संपादन ${hindi}। इसकी सेटिंग्स सहेजी हुई हैं।`;
}

// ── Lookup ────────────────────────────────────────────────────────────────
const exact = new Map();
const reverse = new Map();
const patterns = [];
const PLACEHOLDER = /\{(\d+)(\+?)\}/g;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

for (const [english, hindi] of Object.entries(DICTIONARY)) {
  if (!/\{\d+\+?\}/.test(english)) {
    exact.set(english, hindi);
    if (hindi !== english && !reverse.has(hindi)) reverse.set(hindi, english);
    continue;
  }
  const groups = [];
  let source = '^';
  let anchor = '';
  let last = 0;
  for (const match of english.matchAll(PLACEHOLDER)) {
    const literal = english.slice(last, match.index);
    if (literal.trim().length > anchor.trim().length) anchor = literal;
    source += escapeRegExp(literal) + (match[2] ? '(.+?)' : '(\\S+)');
    groups.push(match[1]);
    last = match.index + match[0].length;
  }
  const tail = english.slice(last);
  if (tail.trim().length > anchor.trim().length) anchor = tail;
  source += escapeRegExp(tail) + '$';
  patterns.push({ regex: new RegExp(source), anchor: anchor.trim(), groups, template: hindi });
}

function translate(text, depth = 0) {
  const hit = exact.get(text);
  if (hit !== undefined) return hit;
  if (depth > 2) return null;
  for (const pattern of patterns) {
    if (pattern.anchor && !text.includes(pattern.anchor)) continue;
    const match = pattern.regex.exec(text);
    if (!match) continue;
    let out = pattern.template;
    pattern.groups.forEach((index, position) => {
      out = out.split(`{${index}}`).join(translatePart(match[position + 1], depth + 1));
    });
    return out;
  }
  return null;
}

// A captured value is translated when it is itself a known phrase; a
// comma-separated list ("a Reel, 30 seconds, hindi captions") item by item.
function translatePart(value, depth) {
  const whole = translate(value, depth);
  if (whole !== null) return whole;
  if (value.includes(', ')) {
    let changed = false;
    const items = value.split(', ').map((item) => {
      const hindi = translate(item, depth);
      if (hindi === null) return item;
      changed = true;
      return hindi;
    });
    if (changed) return items.join(', ');
  }
  return value;
}

/** Translate one English UI string to the current language; null when unknown. */
export function translateText(text) {
  const key = String(text ?? '').trim().replace(/\s+/g, ' ');
  return key ? translate(key) : null;
}

// ── DOM walk ──────────────────────────────────────────────────────────────
let language = 'en';
const textOriginals = new WeakMap();   // text node → English nodeValue
const textApplied = new WeakMap();     // text node → what we last wrote
const attrOriginals = new WeakMap();   // element → { attr: English }
const attrApplied = new WeakMap();     // element → { attr: written }

function targetFor(source) {
  const lead = source.match(/^\s*/)[0];
  const trail = source.match(/\s*$/)[0];
  const core = source.slice(lead.length, source.length - trail.length);
  if (!core) return source;
  const key = core.replace(/\s+/g, ' ');
  let out = null;
  if (language === 'en') out = reverse.get(key) ?? null;
  else out = translate(key);
  if (out === null || out === key) return source;
  return lead + out + trail;
}

function processText(node) {
  const value = node.nodeValue;
  if (!value || !value.trim()) return;
  let source;
  if (textApplied.get(node) === value) {
    source = textOriginals.get(node);
  } else {
    source = value; // app.js wrote a new English value
    textOriginals.set(node, value);
    textApplied.delete(node);
  }
  const target = targetFor(source);
  if (target === source) {
    if (node.nodeValue !== source) node.nodeValue = source;
    textApplied.delete(node);
  } else {
    if (node.nodeValue !== target) node.nodeValue = target;
    textApplied.set(node, target);
  }
}

function processAttributes(element) {
  for (const name of ATTRIBUTES) {
    if (!element.hasAttribute(name)) continue;
    const value = element.getAttribute(name);
    if (!value.trim()) continue;
    let originals = attrOriginals.get(element);
    let applied = attrApplied.get(element);
    if (!originals) { originals = {}; attrOriginals.set(element, originals); }
    if (!applied) { applied = {}; attrApplied.set(element, applied); }
    let source;
    if (applied[name] === value) source = originals[name];
    else { source = value; originals[name] = value; delete applied[name]; }
    const target = targetFor(source);
    if (target === source) {
      if (value !== source) element.setAttribute(name, source);
      delete applied[name];
    } else {
      if (value !== target) element.setAttribute(name, target);
      applied[name] = target;
    }
  }
}

function skips(element) {
  return SKIP_TAGS.has(element.nodeName.toUpperCase()) || SKIP_IDS.has(element.id) || element.getAttribute('translate') === 'no';
}

function walk(root) {
  if (root.nodeType === Node.TEXT_NODE) { processText(root); return; }
  if (root.nodeType !== Node.ELEMENT_NODE || skips(root)) return;
  processAttributes(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.nodeType === Node.ELEMENT_NODE && skips(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  });
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE) processText(node);
    else processAttributes(node);
  }
}

// ── Mutations: debounced to one pass per frame, so text app.js writes is
// translated before it paints. ───────────────────────────────────────────────
let observer = null;
const pending = new Map(); // node → 'tree' | 'attrs'
let frameHandle = 0;
let timerHandle = 0;

// Before the next paint when the window is visible; within 50 ms regardless
// (requestAnimationFrame pauses while the window is hidden or minimised).
function schedule() {
  if (frameHandle || timerHandle) return;
  if (typeof requestAnimationFrame === 'function') frameHandle = requestAnimationFrame(flush);
  timerHandle = setTimeout(flush, 50);
}

function flush() {
  if (frameHandle) { cancelAnimationFrame(frameHandle); frameHandle = 0; }
  if (timerHandle) { clearTimeout(timerHandle); timerHandle = 0; }
  const work = [...pending.entries()];
  pending.clear();
  for (const [node, mode] of work) {
    if (!node.isConnected) continue;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!element || element.closest(BLOCKED)) continue; // inside the log panel, a code block, the language picker…
    if (mode === 'attrs') { if (node.nodeType === Node.ELEMENT_NODE) processAttributes(node); }
    else walk(node);
  }
  observer?.takeRecords(); // drop the records our own writes produced
}

function onMutations(records) {
  for (const record of records) {
    if (record.type === 'childList') {
      for (const node of record.addedNodes) pending.set(node, 'tree');
    } else if (record.type === 'characterData') {
      pending.set(record.target, 'tree');
    } else if (record.type === 'attributes') {
      if (pending.get(record.target) !== 'tree') pending.set(record.target, 'attrs');
    }
  }
  if (pending.size) schedule();
}

function translateAll() {
  if (!document.body) return;
  walk(document.body);
  observer?.takeRecords();
}

// ── Public API ────────────────────────────────────────────────────────────
export function currentLanguage() {
  return language;
}

export function setLanguage(code) {
  language = LANGUAGES.some(([value]) => value === code) ? code : 'en';
  try { localStorage.setItem(STORAGE_KEY, language); } catch { /* remembering is optional */ }
  document.documentElement.lang = language;
  const select = document.getElementById('uiLanguage');
  if (select && select.value !== language) select.value = language;
  translateAll();
}

export function initI18n() {
  let saved = 'en';
  try { saved = localStorage.getItem(STORAGE_KEY) || 'en'; } catch { /* default */ }

  const select = document.getElementById('uiLanguage');
  if (select) {
    for (const [value, label] of LANGUAGES) {
      if (!Array.from(select.options).some((option) => option.value === value)) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
      }
    }
    select.addEventListener('change', () => setLanguage(select.value));
  }

  if (!observer && typeof MutationObserver === 'function') {
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
  }
  setLanguage(saved);
}
