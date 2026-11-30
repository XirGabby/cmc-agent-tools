// Local dev entry for the HTTP API — imports the shared app and listens.
// On Vercel the same app is served by api/index.ts (serverless).
import { app } from "./app.js";

const PORT = Number(process.env.PORT ?? 3000);
const SELLER_ADDRESS =
  process.env.SELLER_ADDRESS ?? "0x6Ff90F36913Cd898254C0BAAE4c15d1FE856a7C0"; // farming wallet

app.listen(PORT, () => {
  console.log(`cmc-agent-tools listening on :${PORT}`);
  console.log(`  seller: ${SELLER_ADDRESS}`);
  console.log(`  networks: eip155:5042002 (Arc Testnet)`);
  console.log(`  price: $0.005 per call — GET /api/quote?symbol=BTC`);
});
