import { describe, expect, it } from 'vitest';
import { validateIntSetting, validateListenAddress } from '@/pages/settings-page';

describe('settings-page runtime validation contract', () => {
  it('allows only 127.0.0.1 loopback listen addresses and rejects IPv6 or invalid ports', () => {
    expect(validateListenAddress('127.0.0.1:18765')).toBeNull();
    expect(validateListenAddress('127.0.0.1:1')).toBeNull();
    expect(validateListenAddress('127.0.0.1:65535')).toBeNull();

    expect(validateListenAddress('[::1]:18765')).not.toBeNull();
    expect(validateListenAddress('0.0.0.0:18765')).not.toBeNull();
    expect(validateListenAddress('localhost:18765')).not.toBeNull();
    expect(validateListenAddress('127.0.0.1:0')).not.toBeNull();
    expect(validateListenAddress('127.0.0.1:65536')).not.toBeNull();
    expect(validateListenAddress('')).not.toBeNull();
  });

  it('enforces backend upper bounds for idleStop, sessionIdle, toolNameBudget and retentionDays', () => {
    expect(validateIntSetting('1', 1, 1440, '实例空闲回收')).toBeNull();
    expect(validateIntSetting('1440', 1, 1440, '实例空闲回收')).toBeNull();
    expect(validateIntSetting('1441', 1, 1440, '实例空闲回收')).not.toBeNull();

    expect(validateIntSetting('1440', 1, 1440, '会话超时')).toBeNull();
    expect(validateIntSetting('1441', 1, 1440, '会话超时')).not.toBeNull();

    expect(validateIntSetting('16', 16, 64, '工具名长度上限')).toBeNull();
    expect(validateIntSetting('64', 16, 64, '工具名长度上限')).toBeNull();
    expect(validateIntSetting('65', 16, 64, '工具名长度上限')).not.toBeNull();

    expect(validateIntSetting('3650', 1, 3650, '日志保留')).toBeNull();
    expect(validateIntSetting('3651', 1, 3650, '日志保留')).not.toBeNull();
  });
});
