import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import solc from 'solc';

const root = path.resolve(import.meta.dirname, '..');
const sources = Object.fromEntries(
  readdirSync(path.join(root, 'src'))
    .filter((f) => f.endsWith('.sol'))
    .map((f) => [f, { content: readFileSync(path.join(root, 'src', f), 'utf8') }]),
);
const input = {
  language: 'Solidity',
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    viaIR: true,
    evmVersion: 'cancun',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode', 'metadata'] } },
  },
};
const output = JSON.parse(
  solc.compile(JSON.stringify(input), {
    import: (source) => {
      if (!source.startsWith('@openzeppelin/contracts/') || source.includes('..'))
        return { error: 'Unsupported import' };
      return { contents: readFileSync(path.join(root, '..', 'node_modules', source), 'utf8') };
    },
  }),
);
for (const error of output.errors ?? []) console.error(error.formattedMessage);
if ((output.errors ?? []).some((e) => e.severity === 'error')) process.exit(1);
const artifact = output.contracts['ExitBondEscrowV1.sol'].ExitBondEscrowV1;
mkdirSync(path.join(root, 'artifacts'), { recursive: true });
writeFileSync(
  path.join(root, 'artifacts', 'LocalSimulationUSDC.json'),
  `${JSON.stringify({ localSimulationOnly: true, chainId: 31337, compiler: solc.version(), ...output.contracts['LocalSimulationUSDC.sol'].LocalSimulationUSDC }, null, 2)}\n`,
);
writeFileSync(
  path.join(root, 'artifacts', 'ExitBondEscrowV1.json'),
  `${JSON.stringify({ compiler: solc.version(), evmVersion: 'cancun', ...artifact }, null, 2)}\n`,
);
console.log(
  `Compiled ExitBondEscrowV1 with ${solc.version()}; deployed bytes=${artifact.evm.deployedBytecode.object.length / 2}`,
);
