// @ts-check
import { describe, expect, it } from 'vitest';
import configPage from '../../src/views/configPage.html';

describe('config page backup UI', () => {
  it('包含云端 / 本地两个目的地与各自的备份范围', () => {
    expect(configPage).toContain('id="backupEnabled"');
    expect(configPage).toContain('id="backupProvider"');
    expect(configPage).toContain('id="backupSchedule"');
    expect(configPage).toContain('id="backupHour"');
    expect(configPage).toContain('id="backupWeeklyDay"');
    expect(configPage).toContain('id="backupRetention"');
    expect(configPage).toContain('id="cloudBackupScope"');
    expect(configPage).toContain('id="cloudIncludeSecrets"');
    expect(configPage).toContain('id="localBackupScope"');
    expect(configPage).toContain('id="localIncludeSecrets"');
    expect(configPage).toContain('id="webdavUrl"');
    expect(configPage).toContain('id="webdavPassword"');
    expect(configPage).toContain('id="s3Endpoint"');
    expect(configPage).toContain('id="s3SecretAccessKey"');
    expect(configPage).toContain('id="s3PathStyle"');
  });

  it('包含测试 / 立即备份 / 列表 / 恢复操作区', () => {
    expect(configPage).toContain('id="cloudTestBtn"');
    expect(configPage).toContain('id="cloudRunBtn"');
    expect(configPage).toContain('id="cloudFilesBtn"');
    expect(configPage).toContain('id="cloudBackupList"');
    expect(configPage).toContain('data-restore=');
    expect(configPage).toContain('id="restoreModeHint"');
  });

  it('密码输入接入脱敏状态与清空按钮（云端 / 本地独立）', () => {
    expect(configPage).toContain('WEBDAV_PASSWORDStatus');
    expect(configPage).toContain('S3_SECRET_ACCESS_KEYStatus');
    expect(configPage).toContain('CLOUD_BACKUP_ENCRYPT_PASSWORDStatus');
    expect(configPage).toContain('LOCAL_BACKUP_ENCRYPT_PASSWORDStatus');
    expect(configPage).toMatch(/wireSecretInput\('webdavPassword', 'WEBDAV_PASSWORD'\)/);
    expect(configPage).toMatch(/wireClearSecretButton\('clearWebdavPassword'/);
    expect(configPage).toMatch(/wireClearSecretButton\('clearS3SecretAccessKey'/);
    expect(configPage).toMatch(/wireClearSecretButton\('clearCloudBackupEncryptPassword'/);
    expect(configPage).toMatch(/wireClearSecretButton\('clearLocalBackupEncryptPassword'/);
  });

  it('不再使用全局备份加密开关', () => {
    expect(configPage).not.toContain('id="backupEncrypt"');
    expect(configPage).not.toContain('id="backupEncryptPassword"');
    expect(configPage).toContain('CLOUD_BACKUP_ENCRYPT_PASSWORD');
    expect(configPage).toContain('LOCAL_BACKUP_ENCRYPT_PASSWORD');
    expect(configPage).toContain('只填桶名，不能带 /');
    expect(configPage).toContain('路径寻址');
  });

  it('调用云端备份接口并按存储类型切换表单', () => {
    expect(configPage).toContain('/api/backup/cloud/test');
    expect(configPage).toContain('/api/backup/cloud/run');
    expect(configPage).toContain('/api/backup/cloud/files');
    expect(configPage).toContain('/api/backup/cloud/restore');
    expect(configPage).toMatch(/__applyCloudBackupVisibility/);
  });
});
