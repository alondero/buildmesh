package dev.buildmesh.remote

import org.junit.Assert.assertEquals
import org.junit.Test

class SharedTextTest {
    @Test fun aSharedPageKeepsItsTitleAboveItsLink() {
        assertEquals("Login loops\nhttps://example.com/1", sharedPrompt("Login loops", " https://example.com/1 "))
    }

    @Test fun aTitleTheTextAlreadyHasIsNotRepeated() {
        assertEquals("Login loops: https://example.com/1", sharedPrompt("Login loops", "Login loops: https://example.com/1"))
        assertEquals("Just text", sharedPrompt(null, "Just text"))
        assertEquals("", sharedPrompt(null, null))
    }

    @Test fun sharedTextNeverReplacesAnUnsentPrompt() {
        assertEquals("shared", appendToDraft("  ", "shared"))
        assertEquals("draft\n\nshared", appendToDraft("draft\n", "shared"))
    }
}
