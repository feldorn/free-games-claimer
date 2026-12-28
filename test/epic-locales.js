// Epic language files (src/locales/epic/). Run with: node test/epic-locales.js
import assert from 'node:assert/strict';
import { EPIC_LANGUAGES, PHRASE_KINDS, RX, isOwnedText, isBaseGameRequiredText } from '../src/locales/epic.js';

let passed = 0;
const t = (title, fn) => {
  fn(); console.log(`✓ [PASS] ${title}`); passed++;
};

t('every file uses known phrase names and non-empty text', () => {
  assert.ok(EPIC_LANGUAGES.en);
  for (const [lang, table] of Object.entries(EPIC_LANGUAGES)) {
    for (const [key, list] of Object.entries(table)) {
      assert.ok(PHRASE_KINDS[key], `${lang}.js: unknown phrase "${key}"`);
      assert.ok(Array.isArray(list) && list.length, `${lang}.js: ${key} must be a non-empty list`);
      for (const s of list) {
        assert.ok(typeof s === 'string' && s.trim().length > 1, `${lang}.js: ${key} has an empty or one-letter phrase`);
        assert.ok(RX[key].test(s), `${lang}.js: ${key} doesn't match its own text "${s}"`);
      }
    }
  }
  for (const key of Object.keys(PHRASE_KINDS)) assert.ok(EPIC_LANGUAGES.en[key], `en.js: ${key} missing`);
});

t('every language covers what a claim needs', () => {
  for (const [lang, table] of Object.entries(EPIC_LANGUAGES)) {
    for (const key of ['continue', 'inLibrary', 'eula', 'accept', 'addToLibrary', 'orderSuccess']) assert.ok(table[key], `${lang}.js: ${key} missing`);
  }
});

// Epic's labels for ordinary buttons (epic.purchase.action.get / buy_now /
// add_to_cart). A phrase that matched one of these would click a paid button
// or report an unclaimed game as owned.
const ORDINARY = ['Get',
  'Buy Now',
  'Add to Cart',
  'Holen',
  'Jetzt kaufen',
  'Obtener',
  'Comprar ahora',
  'Cómpralo ya',
  'Obtenir',
  'Acheter',
  'Ottieni',
  'Compra ora',
  'Zdobądź',
  'Kup teraz',
  'Obter',
  'Compre agora',
  'Получить',
  'Al',
  '入手',
  '今すぐ購入',
  '받기',
  '获取',
  '獲取',
  'ดาวน์โหลด',
  'اقتناء'];
t('nothing matches an ordinary Get / Buy now button', () => {
  for (const label of ORDINARY) {
    for (const key of Object.keys(PHRASE_KINDS)) {
      // Only looked for inside the checkout, where it is the confirm button.
      if (key === 'addToLibrary') continue;
      assert.ok(!RX[key].test(label), `${key} matches the ordinary button "${label}"`);
    }
  }
});

t('short words only match a whole button', () => {
  for (const s of ['Accept All Cookies', 'Aceptar todas las cookies', 'Alle akzeptieren', 'No acepto']) assert.ok(!RX.accept.test(s), s);
  for (const s of ['Continue Browsing', 'Continuar explorando', 'Kontynuuj przeglądanie']) assert.ok(!RX.continue.test(s), s);
  assert.ok(RX.accept.test(' I Accept\n'));
});

t('spacing and apostrophes are flexible', () => {
  assert.ok(RX.orderSuccess.test('It’s all yours'));
  assert.ok(RX.orderSuccess.test('Merci pour votre commande\u00a0!'));
  assert.ok(RX.addToLibrary.test('Add  to\nlibrary'));
});

t('text matched before the language files still matches', () => {
  const before = {
    continue: ['Continue', 'Weiter', 'Continuer', 'Continuar', 'Continua'],
    yesBuyNow: ['Yes, buy now', 'Ja, jetzt kaufen', 'Sí, comprar ahora'],
    accept: ['Accept', 'I Accept', 'Akzeptieren', 'Ich stimme zu', 'Aceptar', 'Acepto'],
    eula: ['End User License Agreement', 'Endbenutzer-Lizenzvereinbarung', 'Endbenutzerlizenzvertrag', 'Acuerdo de licencia de usuario final'],
    addToLibrary: ['Add to library', 'Place Order', 'Zur Bibliothek hinzufügen', 'Bestellung abschließen', 'Jetzt kaufen', 'Añadir a la biblioteca'],
    orderSuccess: ['Thanks for your order!', 'It\'s all yours', 'Vielen Dank für deine Bestellung', 'Vielen Dank für Ihre Bestellung', 'Bestellung erfolgreich', 'Alles gehört dir', 'Alles gehört Ihnen', '¡Gracias por tu pedido!', 'Es todo tuyo'],
    continueBrowsing: ['Continue Browsing', 'Weiter surfen', 'Weiter shoppen', 'Seguir explorando'],
    downloadLauncher: ['Download Launcher', 'Launcher herunterladen', 'Descargar el iniciador'],
    launcherHeading: ['Final step', 'Is Epic Games Launcher installed?', 'Letzter Schritt', 'Ist der Epic Games Launcher installiert?', 'Último paso', '¿Tienes instalado el iniciador de Epic Games?'],
    launcherInstalled: ['Yes, it\'s installed', 'Sí, está instalado'],
    close: ['Close', 'Schließen', 'Cerrar'],
    captchaWall: ['One more step', 'Please complete a security check to continue'],
    checkoutRegionLocked: ['This item is unavailable in your region.', 'no está disponible en tu región'],
  };
  for (const [key, list] of Object.entries(before)) for (const s of list) assert.ok(RX[key].test(s), `${key}: ${s}`);
  for (const s of ['in library',
    'in der bibliothek',
    'en biblioteca',
    'en la biblioteca',
    'dans la bibliothèque',
    'in libreria',
    'in biblioteca',
    'na biblioteca',
    'w bibliotece',
    'kütüphanede',
    'ライブラリ内',
    '라이브러리에 있음',
    '在库中',
    '在資料庫中']) assert.ok(isOwnedText(s), s);
  for (const s of ['', null, 'loading', 'get', 'add to library', 'requires base game']) assert.ok(!isOwnedText(s), String(s));
  assert.ok(isBaseGameRequiredText('requires base game'));
  assert.ok(!isBaseGameRequiredText('get'));
});

console.log(`\n${passed} passed`);
