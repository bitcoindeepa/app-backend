import { createHmac } from 'crypto';
import { USER } from './test-app';

/** Mini App initData signed the way Telegram does */
export function signedInitData(userId = USER): string {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000) - 5),
    user: JSON.stringify({ id: Number(userId), first_name: 'Mini' }),
  };
  const dcs = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData')
    .update(process.env.TELEGRAM_BOT_TOKEN!)
    .digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}
