// Canonical native UTXO networks. Use one mapping for wallet transport and
// address-only funding so neither can accept a network the other rejects.
const NETWORKS = Object.freeze({
  mainnet: Object.freeze({ genesisHash: '0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab', hrp: 'sys' }),
  testnet: Object.freeze({ genesisHash: '0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222', hrp: 'tsys' }),
  regtest: Object.freeze({ genesisHash: '28a2c2d251f46fac05ade79085cbcb2ae4ec67ea24f1f1c7b40a348c00521194', hrp: 'bcrt' }),
});

export function sentryNetworkScope(scope) {
  const network = scope?.network;
  return typeof network === 'string' && Object.hasOwn(NETWORKS, network) &&
    scope?.chain?.genesisHash === NETWORKS[network].genesisHash ? NETWORKS[network] : null;
}
