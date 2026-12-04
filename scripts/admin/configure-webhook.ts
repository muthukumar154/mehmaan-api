import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

/**
 * Programmatically configure Meta's webhook subscription using the Graph API.
 *
 * Meta's API allows updating the webhook callback URL and verify token directly
 * via a Graph API call to the WABA/App endpoint, bypassing the dashboard clicks.
 *
 * Required env:
 *   WHATSAPP_VERIFY_TOKEN
 *   WHATSAPP_ACCESS_TOKEN or a hotel token from storage
 *   APP_BASE_URL (or tunnel URL)
 *   WHATSAPP_APP_ID (Meta App ID)
 */

async function main(): Promise<void> {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const baseUrl = process.env.APP_BASE_URL;
  const appId = process.env.WHATSAPP_APP_ID || process.env.WHATSAPP_WABA_ID;
  const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
  const graphBase = process.env.WHATSAPP_GRAPH_BASE || 'https://graph.facebook.com';

  if (!verifyToken || !baseUrl) {
    console.error('Error: WHATSAPP_VERIFY_TOKEN and APP_BASE_URL must be set in .env');
    process.exit(1);
  }

  const callbackUrl = `${baseUrl.replace(/\/+$/, '')}/api/webhooks/whatsapp`;
  console.log(`Target Callback URL: ${callbackUrl}`);
  console.log(`Verify Token length: ${verifyToken.length}`);

  // To update webhook via Graph API, we need a permanent or system user access token with
  // whatsapp_business_management permissions, or an App Access Token (`app_id|app_secret`).
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  const clientId = process.env.WHATSAPP_CLIENT_ID || appId;

  if (!clientId || !appSecret) {
    console.log(
      '\nNote: Meta requires App Access Token or User Access Token to update webhooks via API.',
    );
    console.log('Set WHATSAPP_APP_ID (or WHATSAPP_CLIENT_ID) and WHATSAPP_APP_SECRET in .env,');
    console.log('or configure the webhook manually in the Meta dashboard:');
    console.log(`  Callback URL:  ${callbackUrl}`);
    console.log(`  Verify Token:  (value of WHATSAPP_VERIFY_TOKEN in .env)`);
    console.log(`  Fields:        messages\n`);
    return;
  }

  const tokenUrl = `${graphBase}/${apiVersion}/oauth/access_token?client_id=${clientId}&client_secret=${appSecret}&grant_type=client_credentials`;
  const tokenRes = await fetch(tokenUrl);
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    error?: { message?: string };
  };

  if (!tokenRes.ok || !tokenData.access_token) {
    console.error(
      'Failed to get App Access Token:',
      tokenData.error?.message || tokenRes.statusText,
    );
    process.exit(1);
  }

  const accessToken = tokenData.access_token;
  const targetAppId = clientId;

  // Update subscription
  const subUrl = `${graphBase}/${apiVersion}/${targetAppId}/subscriptions`;
  const body = new URLSearchParams({
    object: 'whatsapp',
    callback_url: callbackUrl,
    verify_token: verifyToken,
    fields: 'messages',
    access_token: accessToken,
  });

  const subRes = await fetch(subUrl, {
    method: 'POST',
    body,
  });
  const subData = (await subRes.json()) as { success?: boolean; error?: { message?: string } };

  if (!subRes.ok || !subData.success) {
    console.error(
      'Failed to update webhook subscription via API:',
      subData.error?.message || subRes.statusText,
    );
    console.log('\nPlease configure manually in the Meta dashboard:\n  Callback URL:', callbackUrl);
    process.exit(1);
  }

  console.log('Successfully configured Meta webhook subscription via Graph API!');
}

main().catch((error: unknown) => {
  console.error('Script failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
