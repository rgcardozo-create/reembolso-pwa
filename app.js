(() => {
  'use strict';

  const LEGACY_STORAGE_KEY = 'reembolso_notinhas_v1';
  const DB_NAME = 'reembolso_notinhas';
  const DB_STORE = 'expenses';
  const CATEGORIES = ['Refeição', 'Combustível', 'Hospedagem', 'Estacionamento', 'Pedágio', 'Uber', 'Outros'];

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
    exportBtn: $('exportBtn'), importBtn: $('importBtn'), importInput: $('importInput')
  };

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
      const found = applyReading(window.LeitorNotinha.interpret(text));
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

  // Almoço até 17h59, janta das 18h em diante.
  function mealFor(hour){ return hour >= 18 ? 'Janta' : 'Almoço'; }

  function applyReading(r){
    const found = [];
    const can = (field) => !touched.has(field) && !els.editingId.value;
    if(r.place && can('place') && !els.placeInput.value.trim()){ els.placeInput.value = r.place; found.push('local'); }
    if(r.amount > 0 && can('amount') && !els.amountInput.value.trim()){ els.amountInput.value = money(r.amount); found.push('valor'); }
    if(r.date && can('date')){ els.dateInput.value = r.date; found.push('data'); }
    if(r.category && can('category')){ setCategory(r.category); found.push('categoria'); }
    const cat = els.categoryInput.value;
    if(cat === 'Refeição' && can('note') && !els.noteInput.value.trim()){
      let hour = r.hour;
      if(hour === null && els.dateInput.value === todayISO()) hour = new Date().getHours();
      if(hour !== null){ els.noteInput.value = mealFor(hour) + ' - '; found.push(mealFor(hour).toLowerCase()); }
    }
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
    els.monthTotal.textContent = money(total);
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
          <div class="expense-meta"><span class="tag">${escapeHtml(e.category)}</span>${formatDate(e.date)}${e.note ? ' · ' + escapeHtml(e.note) : ''}</div>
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
    const monthName = monthLabel(selectedMonth());
    const mode = getPdfMode();
    els.pdfMode.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    const items = list.map((e,i) => mode === 'completo' ? `
        <section class="report-expense">
          <h3>${String(i+1).padStart(2,'0')} · ${escapeHtml(e.place || '')} — ${money(e.amount)}</h3>
          <p>${formatDate(e.date)} · ${escapeHtml(e.category)}${e.note ? ' · ' + escapeHtml(e.note) : ''}</p>
          ${e.photo ? `<img class="report-img" src="${escapeHtml(e.photo)}" alt="Comprovante ${i+1}" loading="lazy">` : ''}
        </section>` : `
        <section class="report-expense">
          <h3>${formatDate(e.date)} · ${escapeHtml(e.category)} · ${escapeHtml(e.place || '')}<span class="report-amount">${money(e.amount)}</span></h3>
          ${e.note ? `<p>${escapeHtml(e.note)}</p>` : ''}
          ${e.photo ? `<img class="report-img" src="${escapeHtml(e.photo)}" alt="Comprovante ${i+1}" loading="lazy">` : '<p>(sem foto)</p>'}
        </section>`).join('');
    els.reportContent.innerHTML = mode === 'completo' ? `
      <h1>Relatório de Reembolso</h1>
      <p class="report-month">${escapeHtml(monthName)}</p>
      <div class="report-summary">
        <div class="report-box"><span>Total</span><strong>${money(total)}</strong></div>
        <div class="report-box"><span>Notinhas</span><strong>${list.length}</strong></div>
      </div>
      <h2>Por categoria</h2>
      <table class="report-table"><tbody>
        ${totalsByCategory(list).map(([c,v]) => `<tr><td>${escapeHtml(c)}</td><td class="num">${money(v)}</td></tr>`).join('')}
      </tbody></table>
      <h2>Comprovantes</h2>${items}` : items;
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
    const monthName = monthLabel(ym);
    const title = monthName.charAt(0).toUpperCase() + monthName.slice(1);

    function footer(){
      const n = doc.getNumberOfPages();
      for(let p = 1; p <= n; p++){
        doc.setPage(p);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...muted);
        if(full) doc.text(`Reembolso de notinhas · ${title}`, M, H - 8);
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
    doc.text(money(total), W - M, 16, {align: 'right'});
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text(`${list.length} notinha(s)`, W - M, 25, {align: 'right'});

    let y = 46;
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
    const cols = [M, M + 10, M + 32, M + 66, W - M];
    function tableHead(){
      doc.setFontSize(8.5); doc.setTextColor(...muted); doc.setFont('helvetica', 'bold');
      doc.text('Nº', cols[0], y); doc.text('Data', cols[1], y); doc.text('Categoria', cols[2], y);
      doc.text('Local', cols[3], y); doc.text('Valor', cols[4], y, {align: 'right'});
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
      doc.text(doc.splitTextToSize(e.category || '', 32)[0] || '', cols[2], y);
      const place = doc.splitTextToSize(e.place || '', cols[4] - cols[3] - 28)[0] || '';
      doc.text(place, cols[3], y);
      doc.setFont('helvetica', 'bold'); doc.text(money(e.amount), cols[4], y, {align: 'right'});
      doc.setDrawColor(...line); doc.line(M, y + 2.2, W - M, y + 2.2);
      y += 7;
    });
    if(y > H - 22){ doc.addPage(); y = 20; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...green);
    doc.text('Total', cols[3], y + 2); doc.text(money(total), W - M, y + 2, {align: 'right'});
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
      const head = doc.splitTextToSize(full ? `${String(i+1).padStart(2,'0')} · ${e.place || ''}` : `${formatDate(e.date)} · ${e.category} · ${e.place || ''}`, CW - 40)[0] || '';
      doc.text(head, M, top + 5);
      doc.text(money(e.amount), W - M, top + 5, {align: 'right'});
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...muted);
      const sub = doc.splitTextToSize(full ? `${formatDate(e.date)} · ${e.category}${e.note ? ' · ' + e.note : ''}` : (e.note || ''), CW)[0] || '';
      doc.text(sub, M, top + 10);

      if(!e.photo){ doc.text('(sem foto)', M, top + 20); }
      else try{
        const img = toJpeg(await loadImage(e.photo), PDF_IMG_MAX_SIDE, PDF_IMG_QUALITY);
        const boxW = CW, boxH = slotH - 15;
        const r = Math.min(boxW / img.width, boxH / img.height);
        const w = img.width * r, h = img.height * r;
        doc.addImage(img.data, 'JPEG', M + (boxW - w)/2, top + 13, w, h, undefined, 'FAST');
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
    [['dateInput','date'],['amountInput','amount'],['placeInput','place'],['noteInput','note']].forEach(([el, f]) => on(els[el], 'input', () => touched.add(f)));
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

  async function init(){
    // Página antiga em cache com app.js novo: recarrega uma vez para pegar o HTML atualizado.
    if(!els.addBtn || !els.pdfBtn){
      let reloaded = false;
      try{ reloaded = sessionStorage.getItem('reembolso_reload_v2') === '1'; sessionStorage.setItem('reembolso_reload_v2', '1'); }catch(e){ reloaded = true; }
      if(!reloaded) return location.reload();
      return;
    }
    els.monthFilter.value = monthISO(todayISO());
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
