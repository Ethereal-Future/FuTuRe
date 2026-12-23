// Re-export BIP-39 / SLIP-0010 helpers from the recovery module so they are
// accessible as a standalone utility without importing the full recovery package.
export {
  entropyToMnemonic,
  mnemonicToEntropy,
  mnemonicToSeed,
  validateMnemonic,
  generateRecoveryPhrase,
  derivePath,
  slip10MasterKey,
  deriveStellarKeypair,
  STELLAR_DERIVATION_PREFIX,
  BIP39_TEST_VECTORS,
  verifyBip39TestVectors,
} from '../recovery/recoveryPhrase.js';
