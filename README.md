# Reembolso de Notinhas

App pessoal (PWA) para lançar as notinhas pagas do próprio bolso e gerar o PDF mensal de reembolso.
Publicado na Vercel: https://reembolsopwa.vercel.app

- Site estático, sem servidor: `index.html`, `style.css`, `app.js`, `sw.js`.
- As notinhas ficam só no aparelho (IndexedDB). Use "Exportar backup" de vez em quando.
- O PDF é gerado no próprio aparelho com jsPDF (`jspdf.umd.min.js`, licença MIT), com as fotos reduzidas para ficar leve.
  Dois formatos: **Para a empresa** (só as fotos com a descrição de cada notinha) e **Completo** (resumo, totais e lista).
- Ao tirar a foto, `leitor.js` recorta a notinha e lê o texto no próprio aparelho (Tesseract, pasta `ocr/`, licença Apache 2.0),
  preenchendo local, valor, data e categoria. Refeição antes das 18h vira "Almoço", a partir das 18h "Janta".

- **Regras de reembolso de alimentação** (política da empresa): em cada refeição escolha onde estava
  (Grande Vitória, Viagem, SP/RJ/Salvador) e qual refeição (café, almoço, jantar). O app mostra quanto a empresa
  reembolsa e quanto fica por sua conta. Almoço em dia útil desconta o ticket do dia (ticket mensal ÷ dias úteis,
  editável em "Regras de reembolso"). Fim de semana e feriados nacionais são marcados sozinhos como dia sem ticket.

## Publicar
Na Vercel: Add New → Project → importar este repositório → Framework "Other", sem build. Ou arrastar a pasta em vercel.com/new.
