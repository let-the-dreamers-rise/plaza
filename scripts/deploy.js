// Deploy PlazaRegistry and PlazaCourt. On BNB Chain mainnet it points at the real Agent ID contract;
// on local/testnet it deploys MockAgentID unless AGENT_ID is set.
const { ethers, network } = require("hardhat");
const MAINNET_AGENT_ID = "0x60b9262456de011f7d15a54cdd8c48baaa8b022f";
async function main() {
  let agentId = process.env.AGENT_ID || (network.config.chainId === 56 ? MAINNET_AGENT_ID : null);
  if (!agentId) { const m = await (await ethers.getContractFactory("MockAgentID")).deploy(); await m.waitForDeployment(); agentId = await m.getAddress(); console.log("MockAgentID", agentId); }
  const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(agentId);
  await reg.waitForDeployment();
  const court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
  await court.waitForDeployment();
  const gas = [(await reg.deploymentTransaction().wait()).gasUsed, (await court.deploymentTransaction().wait()).gasUsed];
  console.log(JSON.stringify({ network: network.name, agentId, registry: await reg.getAddress(), court: await court.getAddress(), gasUsed: gas.map(String) }));
}
main().catch((e) => { console.error(e); process.exit(1); });
