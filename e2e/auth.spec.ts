import { test, expect } from './fixtures/isolated-env'

test.describe('Authentication', () => {
  test.beforeEach(async ({ page }) => {
    // Start fresh - ensure logged out
    await page.context().clearCookies()
  })

  test('shows login page when not authenticated', async ({ page }) => {
    await page.goto('/')

    // Should redirect to login (may have query params like ?expired=true&returnTo=...)
    await expect(page).toHaveURL(/\/login/)

    // Should show login form
    await expect(page.locator('#email')).toBeVisible()
    await expect(page.locator('#password')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  })

  test('shows validation error with empty credentials', async ({ page }) => {
    await page.goto('/login')

    // HTML5 validation prevents empty submission - verify fields are required
    const emailField = page.locator('#email')
    const passwordField = page.locator('#password')

    await expect(emailField).toHaveAttribute('required', '')
    await expect(passwordField).toHaveAttribute('required', '')
  })

  test('shows error with invalid credentials', async ({ page }) => {
    await page.goto('/login')

    // Enter invalid credentials
    await page.locator('#email').fill('invalid@test.com')
    await page.locator('#password').fill('wrongpassword')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()

    // Should show error message (role="alert")
    await expect(page.locator('[role="alert"]')).toBeVisible({ timeout: 5000 })
  })

  test('successful login redirects to app', async ({ page }) => {
    await page.goto('/login')

    // Enter valid credentials (from seed data)
    await page.locator('#email').fill('dev@ship.local')
    await page.locator('#password').fill('admin123')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()

    // Should redirect to app (not /login)
    await expect(page).not.toHaveURL('/login', { timeout: 5000 })

    // Should show Documents page (default landing after login)
    await expect(page.locator('h1', { hasText: 'Documents' })).toBeVisible({ timeout: 5000 })
  })

  test('logout returns to login page', async ({ page }) => {
    // First login
    await page.goto('/login')
    await page.locator('#email').fill('dev@ship.local')
    await page.locator('#password').fill('admin123')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()

    // Wait for app to load
    await expect(page).not.toHaveURL('/login', { timeout: 5000 })

    // Click user avatar (logout button) - it's the button with user's initial
    const logoutButton = page.locator('button').filter({ hasText: /^[A-Z]$/ }).last()
    await logoutButton.click()

    // Should redirect to login
    await expect(page).toHaveURL('/login', { timeout: 5000 })
  })

  test('logout invalidates the previous server session cookie', async ({ page, apiServer }) => {
    await page.goto('/login')
    await page.locator('#email').fill('dev@ship.local')
    await page.locator('#password').fill('admin123')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page).not.toHaveURL('/login', { timeout: 5000 })
    await expect(page.locator('h1', { hasText: 'Documents' })).toBeVisible({ timeout: 5000 })

    const oldSession = (await page.context().cookies()).find(cookie => cookie.name === 'session_id')
    expect(oldSession, 'login should issue a session cookie').toBeTruthy()

    const meBeforeLogout = await page.request.get(`${apiServer.url}/api/auth/me`)
    expect(meBeforeLogout.status()).toBe(200)

    const logoutButton = page.locator('button').filter({ hasText: /^[A-Z]$/ }).last()
    await logoutButton.click()
    await expect(page).toHaveURL('/login', { timeout: 5000 })

    // Risk mitigated: logout must revoke the server-side session, not just remove the browser cookie.
    const meWithOldSession = await page.request.get(`${apiServer.url}/api/auth/me`, {
      headers: { Cookie: `session_id=${oldSession!.value}` },
    })
    expect(meWithOldSession.status()).toBe(401)
  })

  test('protected route redirects to login when not authenticated', async ({ page }) => {
    // Try to access protected route directly
    await page.goto('/docs')

    // Should redirect to login (may have query params like ?expired=true&returnTo=...)
    await expect(page).toHaveURL(/\/login/)
  })

  test('login is case-insensitive for email', async ({ page }) => {
    await page.goto('/login')

    // Enter valid credentials with different case (seed uses 'dev@ship.local')
    await page.locator('#email').fill('DEV@SHIP.LOCAL')
    await page.locator('#password').fill('admin123')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()

    // Should redirect to app (not /login) - login succeeds despite different case
    await expect(page).not.toHaveURL('/login', { timeout: 5000 })

    // Should show Documents page (default landing after login)
    await expect(page.locator('h1', { hasText: 'Documents' })).toBeVisible({ timeout: 5000 })
  })
})
