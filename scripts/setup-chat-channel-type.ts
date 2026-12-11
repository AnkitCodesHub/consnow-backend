/**
 * Creates or repairs the Stream channel type "consnow_dm" (the chat rulebook, step B8).
 *
 *   npm run chat:channel-type             only CHECKS and lists differences (writes nothing)
 *   npm run chat:channel-type -- --apply  creates the type, or repairs it to match the rules
 *
 * It reads STREAM_API_KEY and STREAM_API_SECRET from the environment, so it goes to whichever
 * Stream app those keys belong to. Run it once per Stream app (development, then production),
 * and again whenever src/messaging/provider/channel-type.ts changes. Running it twice is safe.
 * It never prints the keys.
 */
import { Secret } from '../src/messaging/messaging.config';
import { ProviderError } from '../src/messaging/provider/messaging-provider';
import { StreamMessagingProvider } from '../src/messaging/provider/stream-messaging.provider';

async function main(): Promise<number> {
  const apiKey = process.env.STREAM_API_KEY;
  const apiSecret = process.env.STREAM_API_SECRET;
  if (!apiKey || !apiSecret) {
    console.error('Set STREAM_API_KEY and STREAM_API_SECRET (for example: node --env-file=.env ...).');
    return 2;
  }
  const apply = process.argv.includes('--apply');
  const provider = new StreamMessagingProvider({ apiKey, apiSecret: new Secret(apiSecret) });

  try {
    if (apply) {
      console.log(`consnow_dm: ${await provider.ensureChannelType()}`);
    }
    const differences = await provider.checkChannelType();
    if (differences.length === 0) {
      console.log('consnow_dm matches the rules.');
      return 0;
    }
    console.log('consnow_dm differs from the rules:');
    for (const line of differences) console.log(`  - ${line}`);
    if (!apply) console.log('Run again with --apply to fix this.');
    return 1;
  } catch (error) {
    // Only the kind of failure is shown; the provider error never carries keys.
    console.error(error instanceof ProviderError ? error.message : 'Unexpected error.');
    return 3;
  }
}

main().then((code) => process.exit(code));
