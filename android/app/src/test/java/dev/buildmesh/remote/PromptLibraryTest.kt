package dev.buildmesh.remote

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PromptLibraryTest {
    @Test fun savedPromptsReadTheDesktopListAndRejectAnOlderDesktop() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(MobileWireFixtures.raw("saved_prompts")))
            server.enqueue(MockResponse().setBody("{\"error\":\"not found\"}"))
            val api = BuildmeshApi(server.url("/").toString(), initialCookie = "bm_session=test; Path=/")
            try {
                val prompts = loadSavedPrompts(api)
                assertEquals(2, prompts.size)
                assertEquals("Review changes", prompts[0].text("name"))
                assertEquals("Review the current changes and report issues.", prompts[0].text("body"))
                assertEquals("/api/prompts", server.takeRequest().path)
                try {
                    loadSavedPrompts(api)
                    fail("An older desktop without saved prompts must not look empty")
                } catch (e: IllegalStateException) {
                    assertTrue(e.message.orEmpty().contains("updated desktop"))
                }
                assertEquals("/api/prompts", server.takeRequest().path)
            } finally {
                api.close()
            }
        }
    }
}
