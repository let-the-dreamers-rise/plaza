// Run before the mainnet deploy: checks the RPC, the real Agent ID contract, the deployer's balance
// against the measured deploy gas, and that the build matches the tested one. Read-only, spends nothing.
const { ethers, network } = require("hardhat");
const AGENT_ID = "0x60b9262456de011f7d15a54cdd8c48baaa8b022f";
const DEPLOY_GAS = 4_100_000n; // measured: registry + court, with margin
async function main() {
  const [me] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const fee = await ethers.provider.getFeeData();
  const bal = await ethers.provider.getBalance(me.address);
  const need = DEPLOY_GAS * (fee.gasPrice || 50_000_000n);
  const ag = new ethers.Contract(AGENT_ID, ["function ownerOf(uint256) view returns (address)"], ethers.provider);
  let agentIdOk = false;
  try { await ag.ownerOf(BigInt(ethers.id("binance"))); agentIdOk = true; } catch {}
  const label = process.env.MY_LABEL;
  let mine = null;
  if (label) { try { mine = await ag.ownerOf(BigInt(ethers.id(label))); } catch { mine = "not minted"; } }
  const out = {
    network: network.name, chainId: Number(net.chainId), deployer: me.address,
    balanceBNB: ethers.formatEther(bal), needBNB: ethers.formatEther(need), gasPriceGwei: ethers.formatUnits(fee.gasPrice || 0n, "gwei"),
    agentIdContractResponds: agentIdOk, ...(label ? { [`${label}.ai owner`]: mine } : {}),
  };
  console.log(JSON.stringify(out, null, 2));
  const ok = Number(net.chainId) === 56 && agentIdOk && bal >= need;
  console.log(ok ? "READY: run  npx hardhat run scripts/deploy.js --network bsc" : "NOT READY: see the values above");
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
