import type { SecretCipher } from '../../src/main/session/secretStore'

/** 测试用假密钥加密：可逆（字节反转 + 前缀），密文里不含明文；available=false 模拟钥匙串不可用。 */
export function fakeCipher(available = true): SecretCipher {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.concat([Buffer.from('enc:'), Buffer.from(plain).reverse()]),
    decrypt: (data) => Buffer.from(data.subarray(4)).reverse().toString('utf8')
  }
}
