/**
 * Prints a new VAPID key pair for Web Push (VAPID_PUBLIC_KEY /
 * VAPID_PRIVATE_KEY). One pair per environment; keep the private key in the
 * secret store. Usage: bun run push:vapid-keys
 */
import { generateVapidKeys } from '../modules/notification/web-push';

const { publicKey, privateKey } = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
