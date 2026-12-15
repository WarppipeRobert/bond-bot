import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedValue {
  readonly cipherText: string;
  readonly iv: string;
  readonly authTag: string;
}

export class CredentialEncryptor {
  private readonly key: Buffer;

  constructor(encodedKey: string) {
    this.key = decodeCredentialEncryptionKey(encodedKey);
  }

  public encrypt(plainText: string): EncryptedValue {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const cipherText = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);

    return {
      cipherText: cipherText.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64')
    };
  }

  public decrypt(value: EncryptedValue): string {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(value.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(value.authTag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(value.cipherText, 'base64')),
      decipher.final()
    ]).toString('utf8');
  }
}

export function decodeCredentialEncryptionKey(encodedKey: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encodedKey) || encodedKey.length % 4 !== 0) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }

  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encodedKey) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}
