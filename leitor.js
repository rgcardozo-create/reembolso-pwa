// Leitor de notinhas: recorte automático da foto + leitura do texto (OCR) no próprio aparelho.
// Nada sai do celular. O motor de leitura (Tesseract, pasta ocr/) só é baixado na primeira leitura.
(() => {
  'use strict';

  // ---------- Recorte automático ----------
  // A notinha costuma ser o papel claro sobre um fundo mais escuro (mesa, mão, carro).
  // Procura a maior área clara contínua e recorta em volta dela.
  function otsu(hist, total){
    let sum = 0; for(let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, th = 128;
    for(let t = 0; t < 256; t++){
      wB += hist[t]; if(!wB) continue;
      const wF = total - wB; if(!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if(between > best){ best = between; th = t; }
    }
    return th;
  }

  function findReceiptBox(img){
    const S = 240;
    const scale = S / Math.max(img.width, img.height);
    const w = Math.max(1, Math.round(img.width * scale)), h = Math.max(1, Math.round(img.height * scale));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d', {willReadFrequently: true});
    ctx.drawImage(img, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    const gray = new Uint8Array(w * h), hist = new Array(256).fill(0);
    for(let i = 0, j = 0; i < px.length; i += 4, j++){
      const g = (px[i] * 0.299 + px[i+1] * 0.587 + px[i+2] * 0.114) | 0;
      gray[j] = g; hist[g]++;
    }
    const th = otsu(hist, w * h);
    // Pouco contraste = fundo também claro; melhor não recortar.
    let dark = 0; for(let t = 0; t < th; t++) dark += hist[t];
    if(dark / (w * h) < 0.12) return null;

    const mask = new Uint8Array(w * h);
    for(let i = 0; i < gray.length; i++) mask[i] = gray[i] > th ? 1 : 0;

    // Maior componente claro (4-vizinhos).
    const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
    let bestBox = null, bestCount = 0;
    for(let start = 0; start < mask.length; start++){
      if(!mask[start] || seen[start]) continue;
      let sp = 0, count = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
      stack[sp++] = start; seen[start] = 1;
      while(sp){
        const p = stack[--sp], x = p % w, y = (p / w) | 0;
        count++;
        if(x < x0) x0 = x; if(x > x1) x1 = x; if(y < y0) y0 = y; if(y > y1) y1 = y;
        const n = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for(const q of n) if(q >= 0 && mask[q] && !seen[q]){ seen[q] = 1; stack[sp++] = q; }
      }
      if(count > bestCount){ bestCount = count; bestBox = {x0, y0, x1, y1}; }
    }
    if(!bestBox) return null;
    const boxArea = (bestBox.x1 - bestBox.x0 + 1) * (bestBox.y1 - bestBox.y0 + 1);
    const frac = boxArea / (w * h);
    // Área pequena demais (achou um reflexo) ou quase a foto toda: não recorta.
    if(frac < 0.08 || frac > 0.92) return null;
    const pad = 1;
    return {
      x: Math.max(0, (bestBox.x0 - pad) / scale),
      y: Math.max(0, (bestBox.y0 - pad) / scale),
      w: Math.min(img.width, (bestBox.x1 - bestBox.x0 + 1 + 2*pad) / scale),
      h: Math.min(img.height, (bestBox.y1 - bestBox.y0 + 1 + 2*pad) / scale)
    };
  }

  // Devolve um canvas com a notinha recortada (ou a foto inteira, se não achou o papel).
  function autoCrop(img, maxSide){
    const box = findReceiptBox(img) || {x: 0, y: 0, w: img.width, h: img.height};
    box.w = Math.min(box.w, img.width - box.x);
    box.h = Math.min(box.h, img.height - box.y);
    const scale = Math.min(1, maxSide / Math.max(box.w, box.h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(box.w * scale));
    c.height = Math.max(1, Math.round(box.h * scale));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
    c.cropped = box.w < img.width || box.h < img.height;
    return c;
  }

  // ---------- Leitura (OCR) ----------
  let workerPromise = null;
  function loadScript(src){
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Falha ao carregar ' + src));
      document.head.appendChild(s);
    });
  }
  async function getWorker(){
    if(!workerPromise){
      workerPromise = (async () => {
        if(!window.Tesseract) await loadScript('ocr/tesseract.min.js');
        const base = new URL('ocr/', location.href).href;
        return window.Tesseract.createWorker('por', 1, {
          workerPath: base + 'worker.min.js',
          corePath: base,
          langPath: base.replace(/\/$/, ''),
          gzip: true,
          cacheMethod: 'write'
        });
      })().catch(e => { workerPromise = null; throw e; });
    }
    return workerPromise;
  }

  async function ocr(canvas){
    const worker = await getWorker();
    const {data} = await worker.recognize(canvas);
    return data.text || '';
  }

  // ---------- Interpretação do texto ----------
  const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

  const CATEGORY_RULES = [
    ['Combustível',   /\b(AUTO ?POSTO|POSTO|COMBUSTIVE|GASOLINA|ETANOL|DIESEL|GNV|ABASTEC|LITROS?)\b/],
    ['Pedágio',       /\b(PEDAGIO|RODOSOL|ECO ?101|ECOVIAS|CONCESSIONARIA|PRACA DE)\b/],
    ['Estacionamento',/\b(ESTACIONAMENTO|ESTAC\.?|PARKING|PERMANENCIA|ESTAPAR|ZONA AZUL)\b/],
    ['Hospedagem',    /\b(HOTEL|POUSADA|HOSPEDAGEM|HOSTEL|DIARIAS?|FLAT)\b/],
    ['Uber',          /\b(UBER|99 ?POP|99APP|CABIFY|TAXI)\b/],
    ['Refeição',      /\b(RESTAURANTE|LANCHONETE|LANCHES?|CHURRASCARIA|PIZZARIA|PADARIA|PANIFICADORA|CAFE|CAFETERIA|BAR|BUFFET|SELF|REFEICAO|REFEICOES|MARMITEX|MARMITA|PRATO|ALMOCO|JANTAR|HAMBURG\w*|BURGER|GRILL|CANTINA|SALGADOS?|ALIMENTOS|ALIMENTACAO|FOOD|BISTRO|SORVETERIA|REFRIGERANTE|SUCO|COCA)\b/]
  ];

  const SKIP_PLACE = /(CNPJ|CPF|\bI\.?E\b|INSCR|CUPOM|DOCUMENTO|NFC|NF-?E|DANFE|EXTRATO|SAT\b|RUA|\bAV\b|AVENIDA|ROD\b|RODOVIA|BAIRRO|CEP|TEL|FONE|CONSUMIDOR|ELETRONIC|AUXILIAR|VIA\b|PAGINA|HTTP|WWW|\d{4,})/;

  function parseMoney(s){
    const n = Number(s.replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
  }

  function findAmount(lines){
    const moneyRe = /(\d{1,3}(?:[.\s]\d{3})*,\s?\d{2})(?!\d)/g;
    const ranked = [
      /VALOR\s*(A\s*)?PAGAR|VALOR\s*PAGO|TOTAL\s*A\s*PAGAR/,
      /\bTOTAL\b(?!\s*(DE\s*)?(ITENS|ITEM|TRIBUTOS|IMPOSTOS|APROX|QTD))/,
      /\bVALOR\b|\bVL\.?\s*TOTAL|\bPAGO\b|DINHEIRO|CARTAO|CREDITO|DEBITO|PIX/
    ];
    for(const re of ranked){
      for(let i = 0; i < lines.length; i++){
        if(!re.test(lines[i])) continue;
        const pick = (l) => { const m = [...l.matchAll(moneyRe)]; return m.length ? parseMoney(m[m.length-1][1]) : NaN; };
        let v = pick(lines[i]);
        if(!(v > 0) && lines[i+1]) v = pick(lines[i+1]);
        if(v > 0 && v < 100000) return v;
      }
    }
    return NaN;
  }

  function findDateTime(text){
    let date = '', hour = null;
    const today = new Date();
    for(const m of text.matchAll(/(\d{2})\s?[\/.-]\s?(\d{2})\s?[\/.-]\s?(\d{4}|\d{2})(?!\d)/g)){
      let [, d, mo, y] = m; d = +d; mo = +mo; y = +y; if(y < 100) y += 2000;
      const dt = new Date(y, mo - 1, d);
      if(dt.getMonth() !== mo - 1 || y < 2015 || dt > today) continue;
      date = `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
      // Hora costuma vir logo depois da data.
      const after = text.slice(m.index, m.index + 40).match(/(\d{2}):(\d{2})/);
      if(after && +after[1] < 24) hour = +after[1];
      break;
    }
    if(hour === null){
      const t = text.match(/\b([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?\b/);
      if(t) hour = +t[1];
    }
    return {date, hour};
  }

  function findPlace(rawLines){
    for(const raw of rawLines.slice(0, 8)){
      const line = raw.replace(/[^\p{L}\d&.\- ]/gu, ' ').replace(/\s+/g, ' ').trim();
      const letters = (line.match(/\p{L}/gu) || []).length;
      if(letters < 4 || letters / line.length < 0.6) continue;
      if(SKIP_PLACE.test(norm(line))) continue;
      return line.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase())
        .replace(/\b(Ltda|Me|Eireli|Epp)\b\.?/g, (w) => w.toUpperCase())
        .replace(/ (Da|De|Do|Das|Dos|E)(?= )/g, (w) => w.toLowerCase()).slice(0, 60);
    }
    return '';
  }

  function interpret(text){
    const rawLines = text.split(/\n+/).map(l => l.trim()).filter(Boolean);
    const lines = rawLines.map(norm);
    const all = lines.join('\n');
    let category = '';
    for(const [cat, re] of CATEGORY_RULES){ if(re.test(all)){ category = cat; break; } }
    const {date, hour} = findDateTime(all);
    return {
      place: findPlace(rawLines),
      amount: findAmount(lines),
      date, hour, category,
      text
    };
  }

  window.LeitorNotinha = {autoCrop, ocr, interpret, preload: () => getWorker().catch(() => {})};
})();
