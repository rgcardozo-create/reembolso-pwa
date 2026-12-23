(() => {
  'use strict';

  const LEGACY_STORAGE_KEY = 'reembolso_notinhas_v1';
  const DB_NAME = 'reembolso_notinhas';
  const DB_STORE = 'expenses';
  const CATEGORIES = ['Refeição', 'Combustível', 'Hospedagem', 'Estacionamento', 'Pedágio', 'Uber', 'Outros'];

  // ---------- Política de alimentação da empresa ----------
  const REGIONS = [
    ['rm', 'Grande Vitória'],
    ['viagem', 'Viagem'],
    ['turistica', 'SP, RJ ou Salvador']
  ];
  const MEALS = ['Café', 'Almoço', 'Jantar'];
  // Limites por refeição. Almoço em dia útil desconta o ticket do dia (exceto na Grande Vitória, onde o ticket já cobre tudo).
  const LIMITS = {
    rm:        {'Café': 0,  'Almoço': 0,  'Jantar': 45},
    viagem:    {'Café': 25, 'Almoço': 55, 'Jantar': 50},
    turistica: {'Café': 25, 'Almoço': 70, 'Jantar': 70}
  };
  const PLANTAO_LIMIT = 45; // Grande Vitória, fim de semana/feriado/plantão: R$ 45 no dia
  const SETTINGS_KEY = 'reembolso_settings';
  const LAST_REGION_KEY = 'reembolso_last_region';
  const RM_CITIES = /\b(VIT[OÓ]RIA|VILA VELHA|SERRA|CARIACICA|VIANA|GUARAPARI|FUND[AÃ]O)\b/i;
  const TOURIST_CITIES = /\b(S[AÃ]O PAULO|RIO DE JANEIRO|SALVADOR)\b/i;

  // PDF leve: cada foto é reduzida e recomprimida só para o PDF (a foto salva no app não muda).
  const PDF_IMG_MAX_SIDE = 900;    // px
  const PDF_IMG_QUALITY = 0.5;     // JPEG

  let db = null;
  let expenses = [];
  let currentPhoto = '';
  let deferredPrompt = null;
  let saving = false;
  let pdfFile = null;
  let pdfJob = 0;

  const $ = (id) => document.getElementById(id);
  const els = {
    monthFilter: $('monthFilter'), monthName: $('monthName'), prevMonth: $('prevMonth'), nextMonth: $('nextMonth'),
    monthTotal: $('monthTotal'), expenseCount: $('expenseCount'), categoryTotals: $('categoryTotals'), monthHint: $('monthHint'),
    formSheet: $('formSheet'), formTitle: $('formTitle'), editingId: $('editingId'), photoPreview: $('photoPreview'), photoPlaceholder: $('photoPlaceholder'),
    cameraBtn: $('cameraBtn'), galleryBtn: $('galleryBtn'), photoInput: $('photoInput'), galleryInput: $('galleryInput'),
    dateInput: $('dateInput'), categoryInput: $('categoryInput'), categoryChips: $('categoryChips'), amountInput: $('amountInput'),
    placeInput: $('placeInput'), noteInput: $('noteInput'),
    saveBtn: $('saveBtn'), clearBtn: $('clearBtn'), statusText: $('statusText'), expensesList: $('expensesList'), reportBtn: $('reportBtn'),
    reportModal: $('reportModal'), reportContent: $('reportContent'), pdfBtn: $('pdfBtn'), pdfInfo: $('pdfInfo'), closeReportBtn: $('closeReportBtn'),
    installBtn: $('installBtn'), addBtn: $('addBtn'), toast: $('toast'), cropToggle: $('cropToggle'), pdfMode: $('pdfMode'),
    exportBtn: $('exportBtn'), importBtn: $('importBtn'), importInput: $('importInput'),
    companyTotal: $('companyTotal'), ownTotal: $('ownTotal'), mealBox: $('mealBox'), regionChips: $('regionChips'),
    mealChips: $('mealChips'), dayOffInput: $('dayOffInput'), policyPreview: $('policyPreview'),
    ticketInput: $('ticketInput'), workDaysInput: $('workDaysInput'), dailyTicket: $('dailyTicket'), rulesTable: $('rulesTable')
  };
  let formRegion = 'rm';
  let formMeal = 'Almoço';

  // ---------- Utilidades ----------
  // Data local (não UTC): toISOString() virava o dia depois das 21h no Brasil.
  function todayISO(){
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }
  function monthISO(dateStr){ return (dateStr || todayISO()).slice(0,7); }
  function monthLabel(ym){
    const [y,m] = ym.split('-');
    const t = new Date(Number(y), Number(m)-1, 1).toLocaleDateString('pt-BR', {month:'long', year:'numeric'});
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function shiftMonth(ym, delta){
    const [y,m] = ym.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
  }
  function money(v){ return Number(v || 0).toLocaleString('pt-BR', {style:'currency', currency:'BRL'}); }
  function uid(){ return 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,8); }
  function setStatus(msg, type='ok') { els.statusText.textContent = msg; els.statusText.className = 'status ' + (type === 'err' ? 'err' : 'ok'); }
  function escapeHtml(s){ return String(s ?? '').replace(/[&<>'"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#039;','"':'&quot;'}[ch])); }
  function formatDate(d){ if(!d) return ''; const [y,m,day]=d.split('-'); return `${day}/${m}/${y}`; }
  function kb(bytes){ return bytes >= 1048576 ? (bytes/1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(bytes/1024)) + ' KB'; }

  let toastTimer = null;
  function toast(msg){
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
  }

  function parseAmount(raw){
    if(!raw) return NaN;
    let s = String(raw).trim().replace(/R\$/gi,'').replace(/\s/g,'');
    if(!s) return NaN;
    if(s.includes(',') && s.includes('.')) s = s.replace(/\./g,'').replace(',', '.');
    else if(s.includes(',')) s = s.replace(',', '.');
    // Só pontos com grupos de 3 dígitos ("1.500", "12.345.678") = separador de milhar.
    else if(/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g,'');
    const n = Number(s.replace(/[^0-9.-]/g,''));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
  }

  // ---------- Regras de reembolso ----------
  function getSettings(){
    let st = {};
    try{ st = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; }catch(e){}
    const ticket = Number(st.ticket), days = Number(st.workDays);
    return {ticket: ticket >= 0 && Number.isFinite(ticket) ? ticket : 630, workDays: days > 0 ? days : 22};
  }
  function saveSettings(st){ try{ localStorage.setItem(SETTINGS_KEY, JSON.stringify(st)); }catch(e){} }
  function dailyTicket(){ const st = getSettings(); return Math.round(st.ticket / st.workDays * 100) / 100; }

  // Feriados nacionais (fixos + Sexta-feira Santa). Carnaval, Corpus Christi e feriados locais: marcar à mão.
  function easter(y){
    const a=y%19, b=Math.floor(y/100), c=y%100, d=Math.floor(b/4), e=b%4, f=Math.floor((b+8)/25), g=Math.floor((b-f+1)/3);
    const h=(19*a+b-d-g+15)%30, i=Math.floor(c/4), k=c%4, l=(32+2*e+2*i-h-k)%7, m=Math.floor((a+11*h+22*l)/451);
    const month=Math.floor((h+l-7*m+114)/31), day=((h+l-7*m+114)%31)+1;
    return new Date(y, month-1, day);
  }
  function isDayOff(dateStr){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return false;
    const [y,m,d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m-1, d);
    if(dt.getDay() === 0 || dt.getDay() === 6) return true;
    const md = dateStr.slice(5);
    const fixed = ['01-01','04-21','05-01','09-07','10-12','11-02','11-15','12-25'];
    if(y >= 2024) fixed.push('11-20');
    if(fixed.includes(md)) return true;
    const gf = easter(y); gf.setDate(gf.getDate() - 2);
    return gf.getMonth() === m-1 && gf.getDate() === d;
  }
  function expenseDayOff(e){ return typeof e.dayOff === 'boolean' ? e.dayOff : isDayOff(e.date); }
  function regionLabel(r){ const x = REGIONS.find(([k]) => k === r); return x ? x[1] : ''; }

  // Notinhas antigas não tinham o campo "refeição": tenta pela observação.
  function expenseMeal(e){
    if(MEALS.includes(e.meal)) return e.meal;
    const n = (e.note || '').toLowerCase();
    if(/jant/.test(n)) return 'Jantar';
    if(/almo/.test(n)) return 'Almoço';
    if(/caf[eé]/.test(n)) return 'Café';
    return '';
  }

  // Regra que vale para uma refeição: limite do dia e explicação.
  function ruleFor(e){
    const region = e.region, meal = expenseMeal(e);
    if(e.category !== 'Refeição') return {key: null, limit: Infinity, text: 'Reembolso integral'};
    if(!LIMITS[region] || !meal) return {key: null, limit: Infinity, text: 'Sem regra: edite e escolha onde estava e a refeição'};
    const off = expenseDayOff(e);
    if(region === 'rm'){
      if(off) return {key: `${e.date}|rm|plantao`, limit: PLANTAO_LIMIT, text: `Grande Vitória, plantão/feriado: até ${money(PLANTAO_LIMIT)} no dia`};
      if(meal === 'Jantar') return {key: `${e.date}|rm|Jantar`, limit: LIMITS.rm.Jantar, text: `Jantar na Grande Vitória (hora extra > 2h): até ${money(LIMITS.rm.Jantar)}`};
      if(meal === 'Almoço') return {key: `${e.date}|rm|Almoço`, limit: 0, text: 'Almoço na Grande Vitória em dia útil: já coberto pelo ticket'};
      return {key: `${e.date}|rm|Café`, limit: 0, text: 'Café na Grande Vitória: não previsto na política'};
    }
    const base = LIMITS[region][meal];
    const where = region === 'turistica' ? 'SP/RJ/Salvador' : 'viagem';
    if(meal === 'Almoço' && !off){
      const t = dailyTicket();
      return {key: `${e.date}|${region}|Almoço`, limit: Math.max(0, base - t), text: `Almoço em ${where}: ${money(base)} − ticket do dia ${money(t)}`};
    }
    return {key: `${e.date}|${region}|${meal}`, limit: base, text: `${meal} em ${where}: até ${money(base)}`};
  }

  // Calcula, para cada notinha, quanto a empresa paga e quanto fica por sua conta.
  // O limite é por refeição no dia: duas notinhas do mesmo jantar dividem o mesmo limite.
  function computeSplit(list){
    const result = new Map(), used = new Map();
    [...list].sort((a,b) => (a.date||'').localeCompare(b.date||'') || String(a.id).localeCompare(String(b.id))).forEach(e => {
      const amount = Number(e.amount || 0);
      const rule = ruleFor(e);
      let company = amount;
      if(rule.key){
        const left = Math.max(0, rule.limit - (used.get(rule.key) || 0));
        company = Math.min(amount, left);
        used.set(rule.key, (used.get(rule.key) || 0) + company);
      }
      company = Math.round(company * 100) / 100;
      result.set(e.id, {company, own: Math.round((amount - company) * 100) / 100, rule: rule.text});
    });
    return result;
  }
  function splitTotals(list, split){
    return list.reduce((t, e) => { const s = split.get(e.id); t.company += s.company; t.own += s.own; return t; }, {company: 0, own: 0});
  }
  function describe(e){
    const meal = e.category === 'Refeição' ? expenseMeal(e) : '';
    return [e.category === 'Refeição' && meal ? meal : e.category, e.category === 'Refeição' ? regionLabel(e.region) : ''].filter(Boolean).join(' · ');
  }

  // ---------- IndexedDB ----------
  function reqToPromise(req){
    return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  }

  function openDB(){
    return new Promise((resolve, reject) => {
      if(!('indexedDB' in window)) return reject(new Error('IndexedDB indisponível'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if(!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE, {keyPath: 'id'});
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // Reabre o banco se a abertura inicial falhou (ex.: iPhone suspendeu o app).
  async function getDB(){
    if(!db) db = await openDB();
    return db;
  }

  async function dbWrite(fn){
    await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      fn(tx.objectStore(DB_STORE));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transação cancelada'));
    });
  }

  const dbPutMany = (items) => dbWrite(store => items.forEach(item => store.put(item)));
  const dbDelete = (id) => dbWrite(store => store.delete(id));
  const dbGetAll = async () => reqToPromise((await getDB()).transaction(DB_STORE, 'readonly').objectStore(DB_STORE).getAll());

  // Move os dados da versão antiga (localStorage) para o IndexedDB uma única vez.
  async function migrateLegacy(){
    let raw;
    try{ raw = localStorage.getItem(LEGACY_STORAGE_KEY); }catch(e){ return; }
    if(!raw) return;
    let old;
    try{ old = JSON.parse(raw); }catch(e){ return; }
    if(Array.isArray(old) && old.length) await dbPutMany(old.filter(e => e && e.id));
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  }

  async function load(){
    await getDB();
    await migrateLegacy();
    expenses = await dbGetAll();
    if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});
  }

  function saveErrorMessage(e){
    console.error(e);
    return e && e.name === 'QuotaExceededError'
      ? 'Sem espaço no aparelho para salvar. Exporte um backup e apague despesas antigas.'
      : `Não foi possível salvar (${(e && (e.name || e.message)) || 'erro'}). Feche e abra o app de novo.`;
  }

  // ---------- Foto ----------
  function loadImage(src){
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Erro ao abrir a imagem.'));
      img.src = src;
    });
  }

  function toJpeg(img, maxSide, quality){
    let {width, height} = img;
    const scale = Math.min(1, maxSide / Math.max(width, height));
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const data = canvas.toDataURL('image/jpeg', quality);
    canvas.width = canvas.height = 0; // libera memória no iPhone
    return {data, width, height};
  }

  function showPhoto(src){
    if(src){
      els.photoPreview.src = src;
      els.photoPreview.classList.remove('hidden');
      els.photoPlaceholder.classList.add('hidden');
    }else{
      els.photoPreview.removeAttribute('src');
      els.photoPreview.classList.add('hidden');
      els.photoPlaceholder.classList.remove('hidden');
    }
  }

  function readFileAsDataURL(file){
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Erro ao ler a imagem.'));
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(file);
    });
  }

  let originalPhoto = '';   // foto sem recorte, para o botão "Usar foto inteira"
  let readJob = 0;
  const touched = new Set(); // campos que a pessoa mexeu: a leitura automática não sobrescreve

  async function handleImage(input){
    const file = input.files && input.files[0];
    input.value = '';
    if(!file) return;
    const job = ++readJob;
    try{
      setStatus('Processando foto...', 'ok');
      const img = await loadImage(await readFileAsDataURL(file));
      originalPhoto = toJpeg(img, 1200, 0.72).data;
      let ocrCanvas = null, cropped = false;
      if(window.LeitorNotinha){
        ocrCanvas = window.LeitorNotinha.autoCrop(img, 1800);
        cropped = ocrCanvas.cropped;
      }
      currentPhoto = cropped ? toJpeg(ocrCanvas, 1200, 0.72).data : originalPhoto;
      showPhoto(currentPhoto);
      els.cropToggle.classList.toggle('hidden', !cropped);
      els.cropToggle.textContent = 'Usar foto inteira';
      if(!ocrCanvas) return setStatus('Foto carregada.', 'ok');

      setStatus(cropped ? 'Notinha recortada. Lendo as informações…' : 'Lendo as informações da notinha…', 'ok');
      const text = await window.LeitorNotinha.ocr(ocrCanvas);
      if(job !== readJob || els.formSheet.classList.contains('hidden')) return;
      const found = applyReading({...window.LeitorNotinha.interpret(text), text});
      setStatus(found.length ? `Preenchido pela foto: ${found.join(', ')}. Confira antes de salvar.` : 'Não consegui ler a notinha. Preencha à mão.', found.length ? 'ok' : 'err');
    }catch(e){
      console.error(e);
      if(job !== readJob) return;
      setStatus(currentPhoto ? 'Foto carregada. Não deu para ler a notinha; preencha à mão.' : (e.message || 'Erro na foto.'), currentPhoto ? 'ok' : 'err');
    }
  }

  function toggleCrop(){
    if(!originalPhoto) return;
    const usingOriginal = currentPhoto === originalPhoto;
    if(usingOriginal && els.cropToggle.dataset.cropped){
      currentPhoto = els.cropToggle.dataset.cropped;
      els.cropToggle.textContent = 'Usar foto inteira';
    }else{
      els.cropToggle.dataset.cropped = currentPhoto;
      currentPhoto = originalPhoto;
      els.cropToggle.textContent = 'Usar recorte';
    }
    showPhoto(currentPhoto);
  }

  // Café até 10h, almoço até 17h59, jantar das 18h em diante.
  function mealFor(hour){ return hour >= 18 ? 'Jantar' : hour < 10 ? 'Café' : 'Almoço'; }

  function applyReading(r){
    const found = [];
    const can = (field) => !touched.has(field) && !els.editingId.value;
    if(r.place && can('place') && !els.placeInput.value.trim()){ els.placeInput.value = r.place; found.push('local'); }
    if(r.amount > 0 && can('amount') && !els.amountInput.value.trim()){ els.amountInput.value = money(r.amount); found.push('valor'); }
    if(r.date && can('date')){ els.dateInput.value = r.date; found.push('data'); }
    if(r.category && can('category')){ setCategory(r.category); found.push('categoria'); }
    if(r.date && can('date')) syncDayOff();
    const cat = els.categoryInput.value;
    if(cat === 'Refeição' && can('meal')){
      let hour = r.hour;
      if(hour === null && els.dateInput.value === todayISO()) hour = new Date().getHours();
      if(hour !== null){ setMeal(mealFor(hour)); found.push(mealFor(hour).toLowerCase()); }
    }
    if(can('region') && r.text){
      const region = TOURIST_CITIES.test(r.text) ? 'turistica' : RM_CITIES.test(r.text) ? 'rm' : '';
      if(region){ setRegion(region); found.push(regionLabel(region)); }
    }
    updatePreview();
    return found;
  }

  // ---------- Formulário ----------
  function renderCategoryChips(){
    const sel = els.categoryInput.value;
    els.categoryChips.innerHTML = CATEGORIES.map(c =>
      `<button type="button" role="radio" aria-checked="${c === sel}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('');
  }
  function setCategory(c){
    els.categoryInput.value = CATEGORIES.includes(c) ? c : 'Outros';
    renderCategoryChips();
    els.mealBox.classList.toggle('hidden', els.categoryInput.value !== 'Refeição');
    updatePreview();
  }
  function chips(list, sel){
    return list.map(([v, l]) => `<button type="button" role="radio" aria-checked="${v === sel}" data-v="${escapeHtml(v)}">${escapeHtml(l)}</button>`).join('');
  }
  function setRegion(r){
    formRegion = LIMITS[r] ? r : 'rm';
    els.regionChips.innerHTML = chips(REGIONS, formRegion);
    updatePreview();
  }
  function setMeal(m){
    formMeal = MEALS.includes(m) ? m : 'Almoço';
    els.mealChips.innerHTML = chips(MEALS.map(x => [x, x === 'Café' ? 'Café da manhã' : x]), formMeal);
    updatePreview();
  }
  function syncDayOff(){ els.dayOffInput.checked = isDayOff(els.dateInput.value); updatePreview(); }
  function lastRegion(){ try{ return localStorage.getItem(LAST_REGION_KEY) || 'rm'; }catch(e){ return 'rm'; } }

  // Mostra no formulário quanto a empresa vai pagar desta notinha.
  function updatePreview(){
    if(!els.policyPreview) return;
    const amount = parseAmount(els.amountInput.value);
    if(els.categoryInput.value !== 'Refeição' || !Number.isFinite(amount) || amount <= 0 || !els.dateInput.value){
      els.policyPreview.innerHTML = ''; return;
    }
    const draft = {id: els.editingId.value || '__draft__', date: els.dateInput.value, category: 'Refeição', amount,
      region: formRegion, meal: formMeal, dayOff: els.dayOffInput.checked};
    const others = expenses.filter(e => e.id !== draft.id);
    const s = computeSplit([...others, draft]).get(draft.id);
    els.policyPreview.innerHTML = `Empresa reembolsa <b>${money(s.company)}</b>` +
      (s.own > 0 ? ` · por sua conta <b>${money(s.own)}</b>` : '') + `<small>${escapeHtml(s.rule)}</small>`;
  }

  function clearForm(){
    els.formTitle.textContent = 'Nova notinha';
    els.editingId.value = '';
    currentPhoto = '';
    originalPhoto = '';
    readJob++;
    touched.clear();
    els.cropToggle.classList.add('hidden');
    delete els.cropToggle.dataset.cropped;
    showPhoto('');
    // Lançando num mês passado? Já sugere uma data dentro dele.
    const month = selectedMonth();
    els.dateInput.value = month === monthISO(todayISO()) ? todayISO() : `${month}-01`;
    els.dayOffInput.checked = isDayOff(els.dateInput.value);
    formRegion = lastRegion();
    setMeal(mealFor(new Date().getHours()));
    setRegion(formRegion);
    setCategory('Refeição');
    els.amountInput.value = '';
    els.placeInput.value = '';
    els.noteInput.value = '';
    setStatus('', 'ok');
  }

  function openForm(){
    els.formSheet.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
  function closeForm(){
    els.formSheet.classList.add('hidden');
    document.body.style.overflow = '';
  }

  // ---------- Lista ----------
  function selectedMonth(){
    if(!els.monthFilter.value) els.monthFilter.value = monthISO(todayISO());
    return els.monthFilter.value;
  }
  function setMonth(ym){ els.monthFilter.value = ym; render(); }

  function getSelected(){
    const month = selectedMonth();
    return expenses.filter(e => monthISO(e.date) === month).sort((a,b)=> (a.date||'').localeCompare(b.date||''));
  }

  function totalsByCategory(list){
    const byCat = {};
    list.forEach(e => byCat[e.category] = (byCat[e.category] || 0) + Number(e.amount || 0));
    return Object.entries(byCat).sort((a,b) => b[1] - a[1]);
  }

  function renderMonthHint(list){
    if(list.length || !expenses.length){ els.monthHint.classList.add('hidden'); return; }
    const latest = expenses.map(e => monthISO(e.date)).sort().pop();
    if(!latest || latest === selectedMonth()){ els.monthHint.classList.add('hidden'); return; }
    els.monthHint.innerHTML = `<span>Sua última notinha é de <b>${escapeHtml(monthLabel(latest))}</b>.</span><button type="button" data-month="${latest}">Ver mês</button>`;
    els.monthHint.classList.remove('hidden');
  }

  function render(){
    const month = selectedMonth();
    els.monthName.textContent = monthLabel(month);
    const list = getSelected();
    const total = list.reduce((s,e)=>s+Number(e.amount||0),0);
    const split = computeSplit(expenses);
    const parts = splitTotals(list, split);
    els.monthTotal.textContent = money(total);
    els.companyTotal.textContent = money(parts.company);
    els.ownTotal.textContent = money(parts.own);
    els.expenseCount.textContent = String(list.length);
    els.categoryTotals.innerHTML = totalsByCategory(list)
      .map(([c,v]) => `<span class="pill">${escapeHtml(c)} <strong>${money(v)}</strong></span>`).join('');
    renderMonthHint(list);

    if(!list.length){
      els.expensesList.className = 'expenses-list empty';
      els.expensesList.textContent = 'Nenhuma notinha neste mês. Toque em “Nova notinha” para lançar.';
      return;
    }
    els.expensesList.className = 'expenses-list';
    els.expensesList.innerHTML = list.map(e => `
      <article class="expense-item">
        ${e.photo ? `<img class="thumb" src="${escapeHtml(e.photo)}" alt="Cupom" loading="lazy">` : '<div class="thumb"></div>'}
        <div class="expense-main">
          <div class="expense-top">
            <span class="expense-place">${escapeHtml(e.place || 'Sem local')}</span>
            <span class="expense-amount">${money(e.amount)}</span>
          </div>
          <div class="expense-meta"><span class="tag">${escapeHtml(describe(e))}</span>${formatDate(e.date)}${e.note ? ' · ' + escapeHtml(e.note) : ''}</div>
          <div class="expense-split" title="${escapeHtml(split.get(e.id).rule)}">Empresa ${money(split.get(e.id).company)}${split.get(e.id).own > 0 ? ` · <span class="own">por sua conta ${money(split.get(e.id).own)}</span>` : ''}</div>
          <div class="expense-actions">
            <button class="edit" type="button" data-edit="${escapeHtml(e.id)}">Editar</button>
            <button class="delete" type="button" data-delete="${escapeHtml(e.id)}">Excluir</button>
          </div>
        </div>
      </article>`).join('');
  }

  async function saveExpense(){
    if(saving) return;
    const amount = parseAmount(els.amountInput.value);
    if(!els.dateInput.value) return setStatus('Informe a data.', 'err');
    if(!Number.isFinite(amount) || amount <= 0) return setStatus('Informe um valor válido.', 'err');
    if(!els.placeInput.value.trim()) return setStatus('Informe o local/estabelecimento.', 'err');
    if(!currentPhoto) return setStatus('Tire ou selecione a foto da notinha.', 'err');

    const data = {
      id: els.editingId.value || uid(),
      date: els.dateInput.value,
      category: els.categoryInput.value,
      amount,
      place: els.placeInput.value.trim(),
      note: els.noteInput.value.trim(),
      region: els.categoryInput.value === 'Refeição' ? formRegion : '',
      meal: els.categoryInput.value === 'Refeição' ? formMeal : '',
      dayOff: els.dayOffInput.checked,
      photo: currentPhoto,
      updatedAt: new Date().toISOString()
    };

    saving = true;
    els.saveBtn.disabled = true;
    try{
      // Grava primeiro; só atualiza a tela se a gravação deu certo.
      await dbPutMany([data]);
    }catch(e){
      return setStatus(saveErrorMessage(e), 'err');
    }finally{
      saving = false;
      els.saveBtn.disabled = false;
    }

    if(data.region) try{ localStorage.setItem(LAST_REGION_KEY, data.region); }catch(e){}
    const idx = expenses.findIndex(e => e.id === data.id);
    if(idx >= 0) expenses[idx] = data; else expenses.push(data);
    els.monthFilter.value = monthISO(data.date);
    render();
    closeForm();
    clearForm();
    toast(idx >= 0 ? 'Notinha atualizada.' : 'Notinha salva.');
  }

  function editExpense(id){
    const e = expenses.find(x => x.id === id); if(!e) return;
    els.formTitle.textContent = 'Editar notinha';
    els.editingId.value = e.id;
    els.dateInput.value = e.date;
    els.dayOffInput.checked = expenseDayOff(e);
    formRegion = LIMITS[e.region] ? e.region : lastRegion();
    setMeal(expenseMeal(e) || 'Almoço');
    setRegion(formRegion);
    setCategory(e.category);
    els.amountInput.value = money(e.amount);
    els.placeInput.value = e.place || '';
    els.noteInput.value = e.note || '';
    currentPhoto = e.photo || '';
    originalPhoto = '';
    readJob++;
    touched.clear();
    els.cropToggle.classList.add('hidden');
    showPhoto(currentPhoto);
    setStatus('', 'ok');
    updatePreview();
    openForm();
  }

  async function deleteExpense(id){
    if(!confirm('Excluir esta notinha?')) return;
    try{
      await dbDelete(id);
    }catch(e){
      console.error(e);
      return toast('Não foi possível excluir. Tente novamente.');
    }
    expenses = expenses.filter(e => e.id !== id);
    if(els.editingId.value === id) clearForm();
    render(); toast('Notinha excluída.');
  }

  // ---------- Relatório (tela) ----------
  function generateReport(){
    const list = getSelected();
    if(!list.length) return toast('Não há notinhas neste mês. Escolha o mês lá em cima.');
    const total = list.reduce((s,e)=>s+Number(e.amount||0),0);
    const split = computeSplit(expenses);
    const parts = splitTotals(list, split);
    const reimb = (e) => { const x = split.get(e.id); return `<p class="report-reimb">Reembolso: <b>${money(x.company)}</b>${x.own > 0 ? ` · por conta do funcionário ${money(x.own)}` : ''} · ${escapeHtml(x.rule)}</p>`; };
    const monthName = monthLabel(selectedMonth());
    const mode = getPdfMode();
    els.pdfMode.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    const items = list.map((e,i) => mode === 'completo' ? `
        <section class="report-expense">
          <h3>${String(i+1).padStart(2,'0')} · ${escapeHtml(e.place || '')} — ${money(e.amount)}</h3>
          <p>${formatDate(e.date)} · ${escapeHtml(describe(e))}${e.note ? ' · ' + escapeHtml(e.note) : ''}</p>
          ${reimb(e)}
          ${e.photo ? `<img class="report-img" src="${escapeHtml(e.photo)}" alt="Comprovante ${i+1}" loading="lazy">` : ''}
        </section>` : `
        <section class="report-expense">
          <h3>${formatDate(e.date)} · ${escapeHtml(describe(e))} · ${escapeHtml(e.place || '')}<span class="report-amount">${money(e.amount)}</span></h3>
          ${e.note ? `<p>${escapeHtml(e.note)}</p>` : ''}
          ${reimb(e)}
          ${e.photo ? `<img class="report-img" src="${escapeHtml(e.photo)}" alt="Comprovante ${i+1}" loading="lazy">` : '<p>(sem foto)</p>'}
        </section>`).join('');
    els.reportContent.innerHTML = mode === 'completo' ? `
      <h1>Relatório de Reembolso</h1>
      <p class="report-month">${escapeHtml(monthName)}</p>
      <div class="report-summary">
        <div class="report-box"><span>Total gasto</span><strong>${money(total)}</strong></div>
        <div class="report-box"><span>Notinhas</span><strong>${list.length}</strong></div>
        <div class="report-box"><span>Empresa reembolsa</span><strong>${money(parts.company)}</strong></div>
        <div class="report-box"><span>Por conta do funcionário</span><strong>${money(parts.own)}</strong></div>
      </div>
      <h2>Por categoria</h2>
      <table class="report-table"><tbody>
        ${totalsByCategory(list).map(([c,v]) => `<tr><td>${escapeHtml(c)}</td><td class="num">${money(v)}</td></tr>`).join('')}
      </tbody></table>
      <h2>Comprovantes</h2>${items}` : `<div class="report-summary">
        <div class="report-box"><span>Total das notinhas</span><strong>${money(total)}</strong></div>
        <div class="report-box"><span>A reembolsar</span><strong>${money(parts.company)}</strong></div>
      </div>${items}`;
    els.reportModal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    els.reportModal.scrollTop = 0;
    preparePdf(list, selectedMonth());
  }

  function closeReport(){
    els.reportModal.classList.add('hidden');
    document.body.style.overflow = '';
    pdfJob++; // cancela um PDF que ainda estiver sendo montado
    pdfFile = null;
  }

  // ---------- PDF ----------
  // O botão antigo usava window.print(), que não faz nada no app instalado no iPhone.
  // Agora o PDF é montado aqui mesmo (jsPDF, guardado junto com o app) e entregue pelo
  // menu de compartilhar (Salvar em Arquivos, WhatsApp, e-mail) ou baixado no computador.
  let jsPdfPromise = null;
  function loadJsPdf(){
    if(window.jspdf) return Promise.resolve(window.jspdf);
    if(!jsPdfPromise){
      jsPdfPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'jspdf.umd.min.js';
        s.onload = () => window.jspdf ? resolve(window.jspdf) : reject(new Error('jsPDF não carregou'));
        s.onerror = () => { jsPdfPromise = null; reject(new Error('Não foi possível carregar o gerador de PDF.')); };
        document.head.appendChild(s);
      });
    }
    return jsPdfPromise;
  }

  async function buildPdf(list, ym, onProgress, mode){
    const full = mode === 'completo';
    const {jsPDF} = await loadJsPdf();
    const doc = new jsPDF({unit: 'mm', format: 'a4', compress: true});
    const W = 210, H = 297, M = 14, CW = W - 2*M;
    const green = [11, 59, 46], muted = [102, 115, 109], line = [220, 226, 222];
    const total = list.reduce((s,e)=>s+Number(e.amount||0),0);
    const split = computeSplit(expenses);
    const parts = splitTotals(list, split);
    const monthName = monthLabel(ym);
    const title = monthName.charAt(0).toUpperCase() + monthName.slice(1);

    function footer(){
      const n = doc.getNumberOfPages();
      for(let p = 1; p <= n; p++){
        doc.setPage(p);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...muted);
        if(full) doc.text(`Reembolso de notinhas · ${title}`, M, H - 8);
        else doc.text(`${title} · Total das notinhas ${money(total)} · A reembolsar ${money(parts.company)}`, M, H - 8);
        doc.text(`Página ${p} de ${n}`, W - M, H - 8, {align: 'right'});
      }
    }

    // --- Página 1: resumo (só no relatório completo) ---
    if(full){
    doc.setFillColor(...green); doc.rect(0, 0, W, 34, 'F');
    doc.setTextColor(255,255,255);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(18);
    doc.text('Relatório de Reembolso', M, 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(11);
    doc.text(title, M, 25);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(18);
    doc.text(money(parts.company), W - M, 16, {align: 'right'});
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text(`a reembolsar · gasto ${money(total)} · ${list.length} notinha(s)`, W - M, 25, {align: 'right'});

    let y = 46;
    doc.setTextColor(...green); doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
    doc.text('Resumo', M, y); y += 6;
    doc.setFontSize(10); doc.setTextColor(20,32,27);
    [['Total gasto', total], ['Empresa reembolsa', parts.company], ['Por conta do funcionário', parts.own]].forEach(([c,v]) => {
      doc.setFont('helvetica', 'normal'); doc.text(c, M, y);
      doc.setFont('helvetica', 'bold'); doc.text(money(v), W - M, y, {align: 'right'});
      doc.setDrawColor(...line); doc.line(M, y + 2, W - M, y + 2);
      y += 7;
    });
    y += 6;
    doc.setTextColor(...green); doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
    doc.text('Por categoria', M, y); y += 6;
    doc.setFontSize(10); doc.setTextColor(20,32,27);
    totalsByCategory(list).forEach(([c,v]) => {
      doc.setFont('helvetica', 'normal'); doc.text(c, M, y);
      doc.setFont('helvetica', 'bold'); doc.text(money(v), W - M, y, {align: 'right'});
      doc.setDrawColor(...line); doc.line(M, y + 2, W - M, y + 2);
      y += 7;
    });

    y += 6;
    doc.setTextColor(...green); doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
    doc.text('Lista de despesas', M, y); y += 6;
    const cols = [M, M + 10, M + 32, M + 74, W - M - 30, W - M];
    function tableHead(){
      doc.setFontSize(8.5); doc.setTextColor(...muted); doc.setFont('helvetica', 'bold');
      doc.text('Nº', cols[0], y); doc.text('Data', cols[1], y); doc.text('Categoria', cols[2], y);
      doc.text('Local', cols[3], y); doc.text('Valor', cols[4], y, {align: 'right'}); doc.text('Reembolso', cols[5], y, {align: 'right'});
      doc.setDrawColor(...line); doc.line(M, y + 2, W - M, y + 2);
      y += 7;
    }
    tableHead();
    doc.setFontSize(9.5);
    list.forEach((e, i) => {
      if(y > H - 22){ doc.addPage(); y = 20; tableHead(); doc.setFontSize(9.5); }
      doc.setTextColor(20,32,27); doc.setFont('helvetica', 'normal');
      doc.text(String(i+1).padStart(2,'0'), cols[0], y);
      doc.text(formatDate(e.date), cols[1], y);
      doc.text(doc.splitTextToSize(describe(e), 40)[0] || '', cols[2], y);
      const place = doc.splitTextToSize(e.place || '', cols[4] - cols[3] - 24)[0] || '';
      doc.text(place, cols[3], y);
      doc.text(money(e.amount), cols[4], y, {align: 'right'});
      doc.setFont('helvetica', 'bold'); doc.text(money(split.get(e.id).company), cols[5], y, {align: 'right'});
      doc.setDrawColor(...line); doc.line(M, y + 2.2, W - M, y + 2.2);
      y += 7;
    });
    if(y > H - 22){ doc.addPage(); y = 20; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...green);
    doc.text('Total', cols[3], y + 2); doc.text(money(total), cols[4], y + 2, {align: 'right'}); doc.text(money(parts.company), cols[5], y + 2, {align: 'right'});
    }

    // --- Comprovantes: 2 por página ---
    // Para a empresa: só a foto e a descrição que foi lançada, sem resumo nem numeração.
    const withPhoto = list.map((e, i) => ({e, i})).filter(x => full ? x.e.photo : true);
    const slotH = (H - 2*M - 10) / 2;
    for(let k = 0; k < withPhoto.length; k++){
      const {e, i} = withPhoto[k];
      if(k % 2 === 0 && (full || k > 0)){ doc.addPage(); }
      const top = M + (k % 2) * (slotH + 6);
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10.5); doc.setTextColor(20,32,27);
      const head = doc.splitTextToSize(full ? `${String(i+1).padStart(2,'0')} · ${e.place || ''}` : `${formatDate(e.date)} · ${describe(e)} · ${e.place || ''}`, CW - 40)[0] || '';
      doc.text(head, M, top + 5);
      doc.text(money(e.amount), W - M, top + 5, {align: 'right'});
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...muted);
      const sx = split.get(e.id);
      const reimbText = `Reembolso ${money(sx.company)}${sx.own > 0 ? ` (por conta do funcionário ${money(sx.own)})` : ''} · ${sx.rule}`;
      const sub = doc.splitTextToSize(full ? `${formatDate(e.date)} · ${describe(e)}${e.note ? ' · ' + e.note : ''}` : (e.note || ''), CW)[0] || '';
      doc.text(sub, M, top + 10);
      doc.setTextColor(...green);
      doc.text(doc.splitTextToSize(reimbText, CW)[0] || '', M, top + (sub ? 14 : 10));

      if(!e.photo){ doc.text('(sem foto)', M, top + 20); }
      else try{
        const img = toJpeg(await loadImage(e.photo), PDF_IMG_MAX_SIDE, PDF_IMG_QUALITY);
        const boxW = CW, boxH = slotH - 19;
        const r = Math.min(boxW / img.width, boxH / img.height);
        const w = img.width * r, h = img.height * r;
        doc.addImage(img.data, 'JPEG', M + (boxW - w)/2, top + 17, w, h, undefined, 'FAST');
      }catch(err){
        doc.text('(foto indisponível)', M, top + 20);
      }
      if(k % 2 === 0 && k + 1 < withPhoto.length){
        doc.setDrawColor(...line); doc.line(M, top + slotH + 3, W - M, top + slotH + 3);
      }
      if(onProgress) onProgress(k + 1, withPhoto.length);
      await new Promise(r => setTimeout(r, 0)); // deixa a tela respirar
    }

    footer();
    return doc.output('blob');
  }

  const PDF_MODE_KEY = 'reembolso_pdf_mode';
  function getPdfMode(){ try{ return localStorage.getItem(PDF_MODE_KEY) === 'completo' ? 'completo' : 'empresa'; }catch(e){ return 'empresa'; } }
  function setPdfMode(mode){
    try{ localStorage.setItem(PDF_MODE_KEY, mode); }catch(e){}
    if(!els.reportModal.classList.contains('hidden')) generateReport();
  }

  async function preparePdf(list, ym){
    const mode = getPdfMode();
    const job = ++pdfJob;
    pdfFile = null;
    els.pdfBtn.disabled = true;
    els.pdfInfo.textContent = 'Preparando PDF…';
    try{
      const blob = await buildPdf(list, ym, (n, t) => {
        if(job === pdfJob) els.pdfInfo.textContent = `Preparando PDF… foto ${n} de ${t}`;
      }, mode);
      if(job !== pdfJob) return;
      pdfFile = new File([blob], mode === 'completo' ? `reembolso-${ym}-completo.pdf` : `reembolso-${ym}.pdf`, {type: 'application/pdf'});
      els.pdfInfo.textContent = `PDF pronto · ${kb(blob.size)}`;
      els.pdfBtn.disabled = false;
    }catch(e){
      console.error(e);
      if(job === pdfJob) els.pdfInfo.textContent = 'Erro ao montar o PDF. Feche e tente de novo.';
    }
  }

  // Precisa ser chamado direto do toque no botão (o iPhone exige isso para compartilhar).
  async function sharePdf(){
    if(!pdfFile) return;
    if(navigator.canShare && navigator.canShare({files: [pdfFile]})){
      try{ await navigator.share({files: [pdfFile], title: pdfFile.name}); return; }
      catch(e){ if(e.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(pdfFile);
    const a = document.createElement('a');
    a.href = url; a.download = pdfFile.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------- Backup ----------
  async function exportBackup(){
    if(!expenses.length) return toast('Não há notinhas para exportar.');
    const payload = JSON.stringify({app: 'reembolso-notinhas', version: 1, exportedAt: new Date().toISOString(), expenses});
    const fileName = `backup-reembolso-${todayISO()}.json`;
    const file = new File([payload], fileName, {type: 'application/json'});

    // No iPhone, o menu de compartilhar permite salvar em Arquivos, enviar por e-mail etc.
    if(navigator.canShare && navigator.canShare({files: [file]})){
      try{ await navigator.share({files: [file], title: 'Backup Reembolso de Notinhas'}); return; }
      catch(e){ if(e.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url; a.download = fileName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function isValidExpense(e){
    return e && typeof e.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date || '') && Number.isFinite(Number(e.amount));
  }

  async function importBackup(){
    const file = els.importInput.files && els.importInput.files[0];
    els.importInput.value = '';
    if(!file) return;
    let items;
    try{
      const parsed = JSON.parse(await file.text());
      items = Array.isArray(parsed) ? parsed : parsed.expenses;
      if(!Array.isArray(items)) throw new Error();
    }catch(e){
      return alert('Arquivo de backup inválido.');
    }
    const valid = items.filter(isValidExpense).map(e => ({...e, amount: Number(e.amount)}));
    if(!valid.length) return alert('Nenhuma despesa válida encontrada no arquivo.');
    const existing = new Set(expenses.map(e => e.id));
    const repeated = valid.filter(e => existing.has(e.id)).length;
    const msg = `Importar ${valid.length} despesa(s)?` + (repeated ? `\n${repeated} já existe(m) e será(ão) substituída(s) pela versão do backup.` : '');
    if(!confirm(msg)) return;
    try{
      await dbPutMany(valid);
      expenses = await dbGetAll();
    }catch(e){
      return alert(saveErrorMessage(e));
    }
    render();
    toast('Backup importado com sucesso.');
  }

  // ---------- Eventos ----------
  function on(el, evt, fn){ if(el) el.addEventListener(evt, fn); }

  function bind(){
    on(els.addBtn, 'click', () => { clearForm(); openForm(); if(window.LeitorNotinha && navigator.onLine) window.LeitorNotinha.preload(); });
    on(els.formSheet, 'click', (ev) => { if(ev.target.closest('[data-close-form]')) closeForm(); });
    on(els.categoryChips, 'click', (ev) => { const b = ev.target.closest('[data-cat]'); if(b){ touched.add('category'); setCategory(b.dataset.cat); } });
    [['dateInput','date'],['amountInput','amount'],['placeInput','place'],['noteInput','note']].forEach(([el, f]) => on(els[el], 'input', () => { touched.add(f); updatePreview(); }));
    on(els.dateInput, 'change', syncDayOff);
    on(els.dayOffInput, 'change', updatePreview);
    on(els.regionChips, 'click', (ev) => { const b = ev.target.closest('[data-v]'); if(b){ touched.add('region'); setRegion(b.dataset.v); } });
    on(els.mealChips, 'click', (ev) => { const b = ev.target.closest('[data-v]'); if(b){ touched.add('meal'); setMeal(b.dataset.v); } });
    const onSettings = () => {
      const ticket = parseAmount(els.ticketInput.value), days = parseInt(els.workDaysInput.value, 10);
      const st = getSettings();
      saveSettings({ticket: Number.isFinite(ticket) && ticket >= 0 ? ticket : st.ticket, workDays: days > 0 ? days : st.workDays});
      renderRules(); render();
    };
    on(els.ticketInput, 'change', onSettings);
    on(els.workDaysInput, 'change', onSettings);
    on(els.cropToggle, 'click', toggleCrop);
    on(els.pdfMode, 'click', (ev) => { const b = ev.target.closest('[data-mode]'); if(b) setPdfMode(b.dataset.mode); });
    on(els.cameraBtn, 'click', () => els.photoInput.click());
    on(els.galleryBtn, 'click', () => els.galleryInput.click());
    on(els.photoInput, 'change', () => handleImage(els.photoInput));
    on(els.galleryInput, 'change', () => handleImage(els.galleryInput));
    on(els.saveBtn, 'click', saveExpense);
    on(els.clearBtn, 'click', clearForm);
    on(els.monthFilter, 'change', render);
    on(els.prevMonth, 'click', () => setMonth(shiftMonth(selectedMonth(), -1)));
    on(els.nextMonth, 'click', () => setMonth(shiftMonth(selectedMonth(), 1)));
    on(els.monthHint, 'click', (ev) => { const b = ev.target.closest('[data-month]'); if(b) setMonth(b.dataset.month); });
    on(els.reportBtn, 'click', generateReport);
    on(els.closeReportBtn, 'click', closeReport);
    on(els.pdfBtn, 'click', sharePdf);
    on(els.exportBtn, 'click', exportBackup);
    on(els.importBtn, 'click', () => els.importInput.click());
    on(els.importInput, 'change', importBackup);
    on(els.amountInput, 'blur', () => { const n=parseAmount(els.amountInput.value); if(Number.isFinite(n)) els.amountInput.value = money(n); });
    on(els.expensesList, 'click', (ev) => {
      const edit = ev.target.closest('[data-edit]');
      const del = ev.target.closest('[data-delete]');
      if(edit) editExpense(edit.dataset.edit);
      if(del) deleteExpense(del.dataset.delete);
    });
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; els.installBtn.classList.remove('hidden'); });
    on(els.installBtn, 'click', async () => { if(!deferredPrompt) return; deferredPrompt.prompt(); deferredPrompt = null; els.installBtn.classList.add('hidden'); });
  }

  function renderRules(){
    const st = getSettings(), t = dailyTicket();
    els.ticketInput.value = money(st.ticket);
    els.workDaysInput.value = String(st.workDays);
    els.dailyTicket.textContent = `Ticket do dia: ${money(t)} (descontado do almoço em viagem, de segunda a sexta).`;
    const cell = (v) => `<td class="num">${v ? money(v) : '—'}</td>`;
    els.rulesTable.innerHTML = `
      <tr><td>Grande Vitória</td><td class="num">—</td><td class="num">ticket</td>${cell(LIMITS.rm.Jantar)}</tr>
      <tr><td>Grande Vitória, plantão/feriado</td><td class="num" colspan="3">${money(PLANTAO_LIMIT)} no dia</td></tr>
      <tr><td>Viagem</td>${cell(LIMITS.viagem['Café'])}<td class="num">${money(LIMITS.viagem['Almoço'])} − ticket</td>${cell(LIMITS.viagem.Jantar)}</tr>
      <tr><td>SP, RJ, Salvador</td>${cell(LIMITS.turistica['Café'])}<td class="num">${money(LIMITS.turistica['Almoço'])} − ticket</td>${cell(LIMITS.turistica.Jantar)}</tr>`;
  }

  async function init(){
    // Página antiga em cache com app.js novo: recarrega uma vez para pegar o HTML atualizado.
    if(!els.addBtn || !els.pdfBtn){
      let reloaded = false;
      try{ reloaded = sessionStorage.getItem('reembolso_reload_v2') === '1'; sessionStorage.setItem('reembolso_reload_v2', '1'); }catch(e){ reloaded = true; }
      if(!reloaded) return location.reload();
      return;
    }
    els.monthFilter.value = monthISO(todayISO());
    renderRules();
    clearForm();
    bind();
    try{
      await load();
    }catch(e){
      console.error(e);
      alert('Não foi possível abrir o banco de dados do aparelho. As notinhas não poderão ser salvas.');
    }
    render();
    if('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('./sw.js').catch(()=>{});
  }

  document.addEventListener('DOMContentLoaded', init);
})();
