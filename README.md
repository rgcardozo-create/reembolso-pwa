# Reembolso de Notinhas

App pessoal (PWA) para lançar as notinhas pagas do próprio bolso e gerar o PDF mensal de reembolso.
Publicado na Vercel: https://reembolsopwa.vercel.app

- Site estático, sem servidor: `index.html`, `style.css`, `app.js`, `sw.js`.
- As notinhas ficam só no aparelho (IndexedDB). Use "Exportar backup" de vez em quando.
- O PDF é gerado no próprio aparelho com jsPDF (`jspdf.umd.min.js`, licença MIT), com as fotos reduzidas para ficar leve.

## Publicar
Na Vercel: Add New → Project → importar este repositório → Framework "Other", sem build. Ou arrastar a pasta em vercel.com/new.
