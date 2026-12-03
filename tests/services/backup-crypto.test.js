import { describe, expect, it } from 'vitest';
import {
  ENCRYPTED_BACKUP_FORMAT,
  decryptBackupText,
  encryptBackupText,
  isEncryptedBackup
} from '../../src/services/backup/crypto.js';

const SAMPLE = JSON.stringify({
  format: 'substracker-backup',
  version: 1,
  subscriptions: [{ id: 'sub-1', name: '测试订阅', expiryDate: '2027-01-01' }],
  config: { TG_BOT_TOKEN: 'should-not-leak' }
});

const options = { iterations: 10000 };

describe('备份文件加密', () => {
  it('加密后是可识别的信封，且不含明文', async () => {
    const text = await encryptBackupText(SAMPLE, 'pass-123456', options);
    const envelope = JSON.parse(text);

    expect(envelope.format).toBe(ENCRYPTED_BACKUP_FORMAT);
    expect(envelope.version).toBe(1);
    expect(envelope.cipher).toBe('AES-256-GCM');
    expect(envelope.kdf.name).toBe('PBKDF2-SHA256');
    expect(envelope.kdf.iterations).toBe(10000);
    expect(envelope.kdf.salt).toBeTruthy();
    expect(envelope.iv).toBeTruthy();
    expect(envelope.data).toBeTruthy();

    // 密文里不应出现任何明文片段
    expect(text).not.toContain('测试订阅');
    expect(text).not.toContain('should-not-leak');
    expect(isEncryptedBackup(envelope)).toBe(true);
  });

  it('同一明文两次加密结果不同（随机盐 + IV）', async () => {
    const a = await encryptBackupText(SAMPLE, 'pass-123456', options);
    const b = await encryptBackupText(SAMPLE, 'pass-123456', options);
    expect(a).not.toBe(b);
    expect(JSON.parse(a).kdf.salt).not.toBe(JSON.parse(b).kdf.salt);
  });

  it('正确密码可以还原原文', async () => {
    const text = await encryptBackupText(SAMPLE, 'pass-123456', options);
    const plaintext = await decryptBackupText(JSON.parse(text), 'pass-123456');
    expect(plaintext).toBe(SAMPLE);
  });

  it('密码错误时报 400 而不是崩溃', async () => {
    const text = await encryptBackupText(SAMPLE, 'pass-123456', options);
    await expect(decryptBackupText(JSON.parse(text), 'wrong-pass')).rejects.toMatchObject({
      status: 400
    });
    await expect(decryptBackupText(JSON.parse(text), 'wrong-pass')).rejects.toThrow(/解密失败/);
  });

  it('密文被篡改时校验失败', async () => {
    const text = await encryptBackupText(SAMPLE, 'pass-123456', options);
    const envelope = JSON.parse(text);
    const dataBytes = Uint8Array.from(atob(envelope.data), (char) => char.charCodeAt(0));
    dataBytes[0] ^= 0xff;
    envelope.data = btoa(String.fromCharCode(...dataBytes));

    await expect(decryptBackupText(envelope, 'pass-123456')).rejects.toThrow(/解密失败/);
  });

  it('未设置密码、结构异常、版本过高都给出明确错误', async () => {
    await expect(encryptBackupText(SAMPLE, '')).rejects.toThrow(/加密密码/);

    const text = await encryptBackupText(SAMPLE, 'pass-123456', options);
    const envelope = JSON.parse(text);

    await expect(decryptBackupText(envelope, '')).rejects.toThrow(/已加密/);
    await expect(decryptBackupText({ ...envelope, data: '' }, 'pass-123456')).rejects.toThrow(/不完整/);
    await expect(decryptBackupText({ ...envelope, version: 9 }, 'pass-123456')).rejects.toThrow(/版本过高/);
    await expect(decryptBackupText({ format: 'other' }, 'pass-123456')).rejects.toThrow(/不是加密备份/);
  });

  it('isEncryptedBackup 只认本项目信封', () => {
    expect(isEncryptedBackup({ format: ENCRYPTED_BACKUP_FORMAT })).toBe(true);
    expect(isEncryptedBackup({ format: 'substracker-backup' })).toBe(false);
    expect(isEncryptedBackup(null)).toBe(false);
  });
});
