/**
 * Definición canónica de redes soportadas por Uniswap.
 *
 * Centraliza las direcciones de contratos, RPCs y metadatos de cada red.
 * Importar desde aquí en vez de definir copias locales.
 */

const config = require('../../config');
const { ValidationError } = require('../../errors/app-error');

const RPC_DEFAULTS = config.uniswap.rpcUrls;
const FALLBACK_RPC_DEFAULTS = config.uniswap.fallbackRpcUrls;
const EXTRA_RPC_DEFAULTS = config.uniswap.extraRpcUrls || {};

const SUPPORTED_NETWORKS = {
  ethereum: {
    id: 'ethereum',
    label: 'Ethereum',
    chainId: 1,
    nativeSymbol: 'ETH',
    explorerUrl: 'https://etherscan.io',
    rpcUrl: RPC_DEFAULTS.ethereum,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.ethereum,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.ethereum || [],
    versions: ['v1', 'v2', 'v3', 'v4'],
    deployments: {
      v1: {
        kind: 'factory',
        eventSource: '0xc0a47dFe034B400B47bDaD5FecDa2621de6c4d95',
      },
      v2: {
        kind: 'factory',
        eventSource: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
      },
      v3: {
        kind: 'factory',
        eventSource: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
        positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
        quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
        swapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x000000000004444c5dc75cB358380D2e3dE08A90',
        stateView: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
        positionManager: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e',
        quoter: '0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203',
      },
    },
  },
  arbitrum: {
    id: 'arbitrum',
    label: 'Arbitrum One',
    chainId: 42161,
    nativeSymbol: 'ETH',
    explorerUrl: 'https://arbiscan.io',
    rpcUrl: RPC_DEFAULTS.arbitrum,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.arbitrum,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.arbitrum || [],
    versions: ['v2', 'v3', 'v4'],
    deployments: {
      v2: {
        kind: 'factory',
        eventSource: '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9',
      },
      v3: {
        kind: 'factory',
        eventSource: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
        positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
        quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
        swapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
        stateView: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990',
        positionManager: '0xd88f38f930b7952f2db2432cb002e7abbf3dd869',
        quoter: '0x3972c00f7ed4885e145823eb7c655375d275a1c5',
      },
    },
  },
  robinhood: {
    id: 'robinhood',
    label: 'Robinhood Chain',
    chainId: 4663,
    nativeSymbol: 'ETH',
    explorerUrl: 'https://robinhoodchain.blockscout.com',
    rpcUrl: RPC_DEFAULTS.robinhood,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.robinhood,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.robinhood || [],
    versions: ['v4'],
    deployments: {
      // v3 se usa sólo para los swaps de fondeo/cierre de posiciones v4.
      // No se expone como versión de LP hasta validar ese flujo por separado.
      v3: {
        kind: 'factory',
        eventSource: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
        quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
        swapRouter: '0xcaf681a66d020601342297493863e78c959e5cb2',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
        stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
        positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
        quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
      },
    },
  },
  // ── Testnet ────────────────────────────────────────────────────────────
  // Existe para validar los flujos on-chain (crear / rebalancear / cerrar,
  // v3 y v4) sin capital real. Direcciones verificadas on-chain: el
  // PositionManager y el StateView v4 devuelven ambos este PoolManager en
  // `poolManager()`. Faucet: https://www.alchemy.com/faucets/base-sepolia
  'base-sepolia': {
    id: 'base-sepolia',
    label: 'Base Sepolia (testnet)',
    chainId: 84532,
    nativeSymbol: 'ETH',
    isTestnet: true,
    explorerUrl: 'https://sepolia.basescan.org',
    rpcUrl: RPC_DEFAULTS.baseSepolia,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.baseSepolia,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.baseSepolia || [],
    versions: ['v3', 'v4'],
    deployments: {
      v3: {
        kind: 'factory',
        eventSource: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24',
        positionManager: '0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2',
        quoter: '0xC5290058841028F1614F3A6F0F5816cAd0df5E27',
        swapRouter: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408',
        stateView: '0x571291b572ed32ce6751a2Cb2486EbEe8DEfB9B4',
        positionManager: '0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80',
        quoter: '0x4a6513c898fe1b2d0e78d3b0e0a4a151589b1cba',
      },
    },
  },

  base: {
    id: 'base',
    label: 'Base',
    chainId: 8453,
    nativeSymbol: 'ETH',
    explorerUrl: 'https://basescan.org',
    rpcUrl: RPC_DEFAULTS.base,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.base,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.base || [],
    versions: ['v2', 'v3', 'v4'],
    deployments: {
      v2: {
        kind: 'factory',
        eventSource: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6',
      },
      v3: {
        kind: 'factory',
        eventSource: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
        positionManager: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
        quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
        swapRouter: '0x2626664c2603336E57B271c5C0b26F421741e481',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x498581ff718922c3f8e6a244956af099b2652b2b',
        stateView: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71',
        positionManager: '0x7c5f5a4bbd8fd63184577525326123b519429bdc',
        quoter: '0x0d5e0F971ED27FBfF6c2837bf31316121532048D',
      },
    },
  },
  optimism: {
    id: 'optimism',
    label: 'Optimism',
    chainId: 10,
    nativeSymbol: 'ETH',
    explorerUrl: 'https://optimistic.etherscan.io',
    rpcUrl: RPC_DEFAULTS.optimism,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.optimism,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.optimism || [],
    versions: ['v2', 'v3', 'v4'],
    deployments: {
      v2: {
        kind: 'factory',
        eventSource: '0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf',
      },
      v3: {
        kind: 'factory',
        eventSource: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
        positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
        quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
        swapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x9a13f98cb987694c9f086b1f5eb990eea8264ec3',
        stateView: '0xc18a3169788f4f75a170290584eca6395c75ecdb',
        positionManager: '0x3c3ea4b57a46241e54610e5f022e5c45859a1017',
        quoter: '0x1f3131a13296fb91c90870043742c3cdbff1a8d7',
      },
    },
  },
  polygon: {
    id: 'polygon',
    label: 'Polygon',
    chainId: 137,
    nativeSymbol: 'POL',
    explorerUrl: 'https://polygonscan.com',
    rpcUrl: RPC_DEFAULTS.polygon,
    fallbackRpcUrl: FALLBACK_RPC_DEFAULTS.polygon,
    extraRpcUrls: EXTRA_RPC_DEFAULTS.polygon || [],
    versions: ['v2', 'v3', 'v4'],
    deployments: {
      v2: {
        kind: 'factory',
        eventSource: '0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C',
      },
      v3: {
        kind: 'factory',
        eventSource: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
        positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
        quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
        swapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
      },
      v4: {
        kind: 'poolManager',
        eventSource: '0x67366782805870060151383f4bbff9dab53e5cd6',
        stateView: '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a',
        positionManager: '0x1ec2ebf4f37e7363fdfe3551602425af0b3ceef9',
        quoter: '0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9',
      },
    },
  },
};

/**
 * Busca la configuración de una red por nombre (case-insensitive).
 * Lanza ValidationError si la red no existe.
 */
function getNetworkConfig(network) {
  const key = String(network || '').toLowerCase();
  const cfg = SUPPORTED_NETWORKS[key];
  if (!cfg) throw new ValidationError(`network no soportada: ${network}`);
  return cfg;
}

module.exports = { SUPPORTED_NETWORKS, getNetworkConfig };
