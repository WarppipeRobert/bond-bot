import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';

describe('CredentialEncryptor', () => {
  it('round trips plaintext with AES-256-GCM', () => {
    const encryptor = new CredentialEncryptor(randomBytes(32).toString('base64'));

    const encrypted = encryptor.encrypt('api-secret');

    expect(encrypted.cipherText).not.toBe('api-secret');
    expect(encryptor.decrypt(encrypted)).toBe('api-secret');
  });

  it('rejects a ciphertext that has been tampered with', () => {
    const encryptor = new CredentialEncryptor(randomBytes(32).toString('base64'));
    const encrypted = encryptor.encrypt('api-secret');

    const replacement = encrypted.cipherText[0] === 'A' ? 'B' : 'A';
    expect(() => encryptor.decrypt({
      ...encrypted,
      cipherText: `${replacement}${encrypted.cipherText.slice(1)}`
    }))
      .toThrow();
  });

  it('rejects a key that is not a base64-encoded 32-byte value', () => {
    expect(() => new CredentialEncryptor('not-a-32-byte-key')).toThrow('CREDENTIAL_ENCRYPTION_KEY');
  });
});
