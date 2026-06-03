import { test, expect, type Page } from './fixtures/isolated-env'

async function getCsrfToken(page: Page, apiUrl: string): Promise<string> {
  const response = await page.request.get(`${apiUrl}/api/csrf-token`)
  expect(response.ok()).toBe(true)
  const data = await response.json()
  return data.token
}

test.describe('Documents', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.locator('#email').fill('dev@ship.local')
    await page.locator('#password').fill('admin123')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()

    // Wait for app to load
    await expect(page).not.toHaveURL('/login', { timeout: 5000 })
  })

  test('can view document list', async ({ page }) => {
    // Navigate to docs
    await page.goto('/docs')

    // Should see Documents heading in the main content area
    await expect(page.getByRole('heading', { name: 'Documents' })).toBeVisible({ timeout: 5000 })
  })

  test('can create a new document', async ({ page }) => {
    await page.goto('/docs')

    // Click New Document button in header (not sidebar)
    const newButton = page.getByRole('button', { name: 'New Document', exact: true })
    await expect(newButton).toBeVisible({ timeout: 5000 })
    await newButton.click()

    // Should navigate to editor
    await expect(page).toHaveURL(/\/documents\/[a-f0-9-]+/, { timeout: 10000 })
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 5000 })
  })

  test('can edit document title', async ({ page }) => {
    await page.goto('/docs')

    // Create a new document first - use exact match for header button
    const newButton = page.getByRole('button', { name: 'New Document', exact: true })
    await expect(newButton).toBeVisible({ timeout: 5000 })
    await newButton.click()

    // Wait for editor
    await expect(page).toHaveURL(/\/documents\/[a-f0-9-]+/, { timeout: 10000 })
    await expect(page.locator('.ProseMirror')).toBeVisible({ timeout: 5000 })

    // Find title input (large title input in editor) and enter text
    const titleInput = page.getByPlaceholder('Untitled')
    await expect(titleInput).toBeVisible({ timeout: 5000 })
    await titleInput.fill('Test Document Title')

    // Wait for save
    await page.waitForResponse(resp => resp.url().includes('/api/documents/') && resp.request().method() === 'PATCH')

    // Verify title was entered
    await expect(titleInput).toHaveValue('Test Document Title')
  })

  test('document list updates when new document created', async ({ page }) => {
    await page.goto('/docs')

    // Wait for main content to load
    await expect(page.getByRole('heading', { name: 'Documents' })).toBeVisible({ timeout: 5000 })

    // Create new document - use exact match for header button
    const newButton = page.getByRole('button', { name: 'New Document', exact: true })
    await newButton.click()

    // Wait for editor
    await expect(page).toHaveURL(/\/documents\/[a-f0-9-]+/, { timeout: 10000 })

    // Give title so it shows in sidebar - use unique timestamp to avoid conflicts
    const uniqueTitle = `Test Doc ${Date.now()}`
    const titleInput = page.getByPlaceholder('Untitled')
    await titleInput.fill(uniqueTitle)

    // Wait for save to complete
    await page.waitForResponse(resp => resp.url().includes('/api/documents/') && resp.request().method() === 'PATCH')

    // The new document should now appear in sidebar - use longer timeout for context update
    await expect(page.getByText(uniqueTitle).first()).toBeVisible({ timeout: 10000 })
  })

  test('invalid content update preserves existing document content', async ({ page, apiServer }) => {
    const csrfToken = await getCsrfToken(page, apiServer.url)
    const preservedText = `Preserve existing content ${Date.now()}`
    const originalContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: preservedText }] }],
    }

    const createResponse = await page.request.post(`${apiServer.url}/api/documents`, {
      headers: { 'x-csrf-token': csrfToken },
      data: {
        title: `Malformed Content Guard ${Date.now()}`,
        document_type: 'wiki',
        content: originalContent,
      },
    })
    expect(createResponse.status()).toBe(201)
    const doc = await createResponse.json()

    try {
      const validUpdate = await page.request.patch(`${apiServer.url}/api/documents/${doc.id}/content`, {
        headers: { 'x-csrf-token': csrfToken },
        data: { content: originalContent },
      })
      expect(validUpdate.status()).toBe(200)

      const initialContentResponse = await page.request.get(`${apiServer.url}/api/documents/${doc.id}/content`)
      expect(initialContentResponse.status()).toBe(200)
      expect(JSON.stringify((await initialContentResponse.json()).content)).toContain(preservedText)

      await page.goto(`/documents/${doc.id}`)
      await expect(page.getByTestId('sync-status')).toContainText('Saved', { timeout: 30000 })
      await expect(page.locator('.ProseMirror')).toContainText(preservedText, { timeout: 30000 })

      // Risk mitigated: malformed editor/API payloads must not corrupt or erase the last valid document body.
      const invalidUpdate = await page.request.patch(`${apiServer.url}/api/documents/${doc.id}/content`, {
        headers: { 'x-csrf-token': csrfToken },
        data: { content: { type: 'doc', content: 'not-an-array' } },
      })
      expect(invalidUpdate.status()).toBe(400)

      const contentResponse = await page.request.get(`${apiServer.url}/api/documents/${doc.id}/content`)
      expect(contentResponse.status()).toBe(200)
      const contentData = await contentResponse.json()
      const serializedContent = JSON.stringify(contentData.content)

      expect(serializedContent).toContain(preservedText)
      expect(serializedContent).not.toContain('not-an-array')

      await page.reload()
      await expect(page.getByTestId('sync-status')).toContainText('Saved', { timeout: 30000 })
      await expect(page.locator('.ProseMirror')).toContainText(preservedText, { timeout: 30000 })
      await expect(page.locator('.ProseMirror')).not.toContainText('not-an-array')
    } finally {
      await page.request.delete(`${apiServer.url}/api/documents/${doc.id}`, {
        headers: { 'x-csrf-token': csrfToken },
      })
    }
  })
})
