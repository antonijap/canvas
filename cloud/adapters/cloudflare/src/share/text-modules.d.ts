// viewer.client.js and viewer.css are bundled as text (wrangler rules: Text for **/*.client.js and **/*.css).
declare module "*.client.js" { const text: string; export default text; }
declare module "*.css" { const text: string; export default text; }
