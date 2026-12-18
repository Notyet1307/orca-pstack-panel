import assert from 'node:assert/strict'

export async function gotoFixture(page, url, origin, nonce) {
  await page.goto(url)
  const actual = await page.evaluate(() => ({
    origin: location.origin,
    nonce: window.__pstackVerifyNonce
  }))
  assert.equal(actual.origin, origin, 'Unexpected fixture origin')
  assert.equal(actual.nonce, nonce, 'Unexpected fixture nonce')
}
