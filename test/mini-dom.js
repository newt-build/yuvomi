/**
 * Modul: Mini-DOM für Markup-Tests (kein jsdom)
 * Zweck: Gerade genug `document`, damit Renderer, die Knoten BAUEN statt
 *        Template-Literale zurückzugeben, im Node-Test laufen - allen voran
 *        `emptyStateHTML()` aus public/utils/empty-state.js, durch das jeder
 *        Leerzustand der App geht.
 *
 * WARUM NICHT jsdom: dieses Repo hat bewusst keine solche Abhängigkeit (siehe
 * den Kopf von test/test-waste-ui.js). Was hier fehlt, fehlt absichtlich -
 * Layout, Events, Selektoren. Wer davon etwas braucht, prüft am falschen Ort.
 *
 * WORAUF MAN SICH VERLASSEN DARF: `outerHTML` gibt Tag, Attribute (inklusive
 * `class`, `id`, `type` und allem per setAttribute Gesetzten), eingefügtes
 * Markup und Textknoten in Einfügereihenfolge aus. Ein Test, der ein Attribut
 * sucht, misst damit den Renderer und nicht diesen Stub - vorausgesetzt, er
 * stellt die GEGENPROBE mit: wenn das gesuchte Attribut im Positivfall nicht
 * erscheint, ist der Stub kaputt und der Test wird rot, statt still zu passen.
 */

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'i-void']);

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function escapeText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

class MiniText {
  constructor(text) { this.text = String(text ?? ''); }
  get outerHTML() { return escapeText(this.text); }
}

class MiniElement {
  constructor(tag) {
    this.tagName = String(tag).toLowerCase();
    this.attributes = new Map();
    // Kinder und roh eingefügtes Markup teilen sich EINE Liste, damit
    // `insertAdjacentHTML('beforeend')` nach einem `appendChild` auch dahinter
    // landet - die Reihenfolge ist in den Renderern bedeutungstragend.
    this.childNodes = [];
    this.style = {};
    this.dataset = {};
    /** @type {any} */
    this.parentNode = null;
  }

  set className(value) { this.attributes.set('class', String(value)); }
  get className() { return this.attributes.get('class') ?? ''; }

  /**
   * Die vier Methoden, die Renderer wirklich rufen (task-detail.js setzt die
   * Popover-Klasse an der Teilaufgabenzeile). Wie `classList` im Browser
   * arbeitet sie auf DEMSELBEN Attribut wie `className`.
   */
  /** @returns {any} */
  get classList() {
    // Ein Test darf sie durch einen eigenen Stub ERSETZEN (einige Suiten tun
    // das am `documentElement`); dann gilt genau dieser Stub.
    if (this._classListOverride) return this._classListOverride;
    const self = this;
    /** @returns {Set<string>} */
    const lesen = () => new Set(self.className.split(/\s+/).filter(Boolean));
    /** @param {Set<string>} set */
    const schreiben = (set) => { self.className = [...set].join(' '); };
    return {
      /** @param {...string} werte */
      add(...werte) { const set = lesen(); for (const w of werte) if (w) set.add(w); schreiben(set); },
      /** @param {...string} werte */
      remove(...werte) { const set = lesen(); for (const w of werte) set.delete(w); schreiben(set); },
      /** @param {string} wert */
      contains(wert) { return lesen().has(wert); },
      /** @param {string} wert @param {boolean} [force] */
      toggle(wert, force) {
        const set = lesen();
        const an = force === undefined ? !set.has(wert) : Boolean(force);
        if (an) set.add(wert); else set.delete(wert);
        schreiben(set);
        return an;
      },
    };
  }
  /** @param {any} value */
  set classList(value) { this._classListOverride = value; }

  set type(value) { this.attributes.set('type', String(value)); }
  get type() { return this.attributes.get('type') ?? ''; }

  set textContent(value) { this.childNodes = [new MiniText(value)]; }
  get textContent() {
    return this.childNodes.map((n) => (n instanceof MiniText ? n.text : (n.textContent ?? ''))).join('');
  }

  setAttribute(name, value) { this.attributes.set(String(name), String(value)); }
  getAttribute(name) { return this.attributes.get(String(name)) ?? null; }
  removeAttribute(name) { this.attributes.delete(String(name)); }
  hasAttribute(name) { return this.attributes.has(String(name)); }

  /** @param {any} node @returns {any} */
  appendChild(node) {
    if (node && typeof node === 'object') node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  /** @param {...any} nodes */
  append(...nodes) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniText(n) : n);
  }
  /** @param {...any} nodes */
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  /**
   * `Element.after(node)` - fuer Renderer, die ein Panel NEBEN ihren Knoten
   * setzen (task-detail.js: die Personenwahl einer Teilaufgabe). Ohne
   * Elternteil ist das wie im Browser ein stilles Nichts: genau daran hing der
   * Kiosk-Fehler, und ein Stub, der es stattdessen anhaengt, machte den Test
   * gruen statt die Zeile rot, auf die es ankommt.
   */
  /** @param {...any} nodes */
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const at = parent.childNodes.indexOf(this);
    for (const n of nodes) {
      if (n && typeof n === 'object') n.parentNode = parent;
      parent.childNodes.splice(at + 1, 0, n);
    }
  }

  /** @param {string} position @param {string} html */
  insertAdjacentHTML(position, html) {
    const raw = { outerHTML: String(html) };
    if (position === 'afterbegin') this.childNodes.unshift(raw);
    else this.childNodes.push(raw);
  }

  /**
   * Merkt sich NUR, DASS einer haengt (`listener`), nicht welcher: Tests fragen
   * hier, ob ein Renderer einen Weg verdrahtet hat, den er bei fehlenden
   * Rechten weglassen soll. Ohne diese Spur liefe so eine Zusicherung ins
   * Leere - `assert.equal(knoten.listener, undefined)` waere immer wahr.
   */
  /** @param {string} typ @param {Function} [fn] */
  addEventListener(typ, fn) {
    this.listener = typ;
    // Der Handler wird zusaetzlich GEMERKT, damit ein Test klicken kann. Die
    // bestehenden Suiten fragen nur `listener` (ob ueberhaupt verdrahtet
    // wurde) - das bleibt unveraendert.
    if (typeof fn === 'function') {
      if (!this.listeners) this.listeners = new Map();
      this.listeners.set(typ, fn);
    }
  }
  /**
   * Loest den gemerkten `click`-Handler aus und gibt sein Ergebnis zurueck
   * (asynchrone Handler lassen sich damit awaiten).
   * @returns {any}
   */
  click() {
    return this.listeners?.get('click')?.({ target: this, currentTarget: this });
  }
  removeEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }

  get innerHTML() { return this.childNodes.map((n) => n.outerHTML).join(''); }

  get outerHTML() {
    const attrs = [...this.attributes].map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
    if (VOID_TAGS.has(this.tagName)) return `<${this.tagName}${attrs}>`;
    return `<${this.tagName}${attrs}>${this.innerHTML}</${this.tagName}>`;
  }
}

/**
 * Setzt `globalThis.document` (und ein knappes `window`), falls noch keins
 * steht, und gibt eine Funktion zum Zurücknehmen zurück.
 */
export function installMiniDom() {
  const vorher = { document: globalThis.document, window: globalThis.window };
  globalThis.document = {
    createElement: (tag) => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: (text) => new MiniText(text),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    documentElement: new MiniElement('html'),
    body: new MiniElement('body'),
  };
  globalThis.window = globalThis.window ?? {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    yuvomi: {},
  };
  return () => {
    globalThis.document = vorher.document;
    globalThis.window = vorher.window;
  };
}

export { MiniElement, MiniText };
