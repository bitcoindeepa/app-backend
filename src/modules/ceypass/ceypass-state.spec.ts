import { CEYPASS_STATES as MIGRATION_STATES } from '../../migrations/20261215000001_user_ceypass_state';
import { CEYPASS_STATES } from './ceypass-state';

describe('CeyPassState', () => {
  it('matches the enum_user_ceypass_state values', () => {
    expect([...CEYPASS_STATES]).toEqual([...MIGRATION_STATES]);
  });
});
