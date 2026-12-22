package dev.buildmesh.remote

import androidx.activity.ComponentActivity
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import kotlin.math.abs
import kotlinx.serialization.json.Json
import java.time.Instant
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class NativeScreensTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun usageCardReadsTheDesktopWireFixture() {
        val row = MobileWireFixtures.array("usage").objects().single()
        compose.setContent { BuildmeshTheme { UsageCard(row) } }
        compose.onNodeWithText("Claude subscription").assertIsDisplayed()
        compose.onNodeWithText("Weekly").assertIsDisplayed()
        compose.onNodeWithText("0.0%").assertIsDisplayed()
        compose.onNode(hasText("Weekly") and hasText("0.0%")).assertIsDisplayed()
        compose.onNodeWithText("Balance remaining").assertDoesNotExist()
        compose.onNode(hasText("Spent this month") and hasText("USD 12.00")).assertIsDisplayed()
        compose.onNodeWithText("0.00 USD").assertDoesNotExist()
        compose.onNodeWithText("Unlimited").assertIsDisplayed()
        compose.onNodeWithText("Last known value", substring = true).assertIsDisplayed()
        fun boundsOf(text: String) = compose.onNodeWithText(text, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot
        assertTrue(boundsOf("Weekly").left < boundsOf("0.0%").left)
        assertTrue(boundsOf("Spent this month").left < boundsOf("USD 12.00").left)
        assertTrue(abs(boundsOf("0.0%").right - boundsOf("USD 12.00").right) <= 1f)
    }

    @Test fun usageCardDrawsTheDesktopResetChipAndPaceTick() {
        val resetAt = Instant.now().plusSeconds(2 * 3600L + 30 * 60L + 30L).toString()
        val row = Json.parseToJsonElement("""
            [{"name":"Claude","meter":{"provider":"anthropic","usageTracked":true,"usage":{
              "provider":"anthropic","loggedIn":true,"windows":[
                {"label":"5-hour","usedPercent":40.0,"resetsAt":"$resetAt"}
              ],"balance":null,"meters":[],"detail":null,"error":null
            }}}]
        """.trimIndent()).objects().single()
        compose.setContent { BuildmeshTheme { UsageCard(row) } }
        compose.onNodeWithText("2h 30m").assertIsDisplayed()
        compose.onNodeWithTag("usage-reset", useUnmergedTree = true).assertExists()
        compose.onNodeWithContentDescription("resets in 2h 30m", substring = true).assertExists()
        compose.onNodeWithContentDescription("Period 50% elapsed").assertExists()
        compose.onNodeWithText("Resets:", substring = true).assertDoesNotExist()
    }

    @Test fun usageCardNamesThePeakRateOfEachGroupOfModels() {
        val row = Json.parseToJsonElement("""
            [{"name":"MiniMax","meter":{"provider":"minimax","usageTracked":true,"peakHours":[
              {"label":"MiniMax Code models","note":"","peak":[{"startMinute":0,"endMinute":10080}]},
              {"label":"DeepSeek Flash","note":"","peak":[]}
            ],"usage":{
              "provider":"minimax","loggedIn":true,"windows":[
                {"label":"5-hour","usedPercent":40.0,"resetsAt":null}
              ],"balance":null,"meters":[],"detail":null,"error":null
            }}}]
        """.trimIndent()).objects().single()
        compose.setContent { BuildmeshTheme { UsageCard(row) } }
        compose.onNode(hasText("MiniMax Code models") and hasText("Peak")).assertIsDisplayed()
        compose.onNode(hasText("DeepSeek Flash") and hasText("Off-peak")).assertIsDisplayed()
        compose.onNodeWithContentDescription("Off-peak hours").assertExists()
    }

    @Test fun usageResetChipKeepsTickingBeyondADay() {
        val resetAt = Instant.now().plusSeconds(2 * 24 * 3600L + 5 * 3600L + 4L).toString()
        val row = Json.parseToJsonElement("""
            [{"name":"Claude","meter":{"provider":"anthropic","usageTracked":true,"usage":{
              "provider":"anthropic","loggedIn":true,"windows":[
                {"label":"5-hour","usedPercent":40.0,"resetsAt":"$resetAt"}
              ],"balance":null,"meters":[],"detail":null,"error":null
            }}}]
        """.trimIndent()).objects().single()
        compose.setContent { BuildmeshTheme { UsageCard(row) } }
        compose.onNodeWithText("2d 5h").assertIsDisplayed()
        compose.waitUntil(timeoutMillis = 10_000L) {
            compose.onAllNodesWithText("2d 4h").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription("resets in 2d 4h", substring = true).assertExists()
    }

    @Test fun pairingUsesNativeInputsAndDeliversTheWholeInvitation() {
        var received = ""
        compose.setContent { BuildmeshTheme { PairScreen("", false) { url, _ -> received = url } } }
        compose.onNodeWithText("Pair with desktop").assertIsNotEnabled()
        compose.onNodeWithText("Pairing URL").performTextInput("https://desktop:1992/#pair=invitation&ca=pin")
        compose.onNodeWithText("Pair with desktop").performScrollTo().performClick()
        compose.runOnIdle { assertEquals("https://desktop:1992/#pair=invitation&ca=pin", received) }
    }

    @Test fun scannedPairingUrlSurvivesRotation() {
        val restoration = StateRestorationTester(compose)
        var received = ""
        restoration.setContent { BuildmeshTheme { PairScreen("", false) { url, _ -> received = url } } }
        compose.onNodeWithText("Pairing URL").performTextInput("https://desktop:1992/#pair=invitation&ca=pin")

        // Rotating recreates the activity, and MainActivity has already cleared
        // the intent a deep link arrived on, so the URL is only still here if
        // the form saved it across the recreation.
        restoration.emulateSavedInstanceStateRestore()

        compose.onNodeWithText("https://desktop:1992/#pair=invitation&ca=pin", substring = false).assertExists()
        compose.onNodeWithText("Pair with desktop").assertIsEnabled().performScrollTo().performClick()
        compose.runOnIdle { assertEquals("https://desktop:1992/#pair=invitation&ca=pin", received) }
    }

    @Test fun savedFormStateIsNotRestoredAcrossDesktopIdentityChanges() {
        val restoration = StateRestorationTester(compose)
        var identity = "desktop-a"
        restoration.setContent {
            BuildmeshTheme {
                DesktopStateBoundary(identity) {
                    val title = rememberSaveable { mutableStateOf("") }
                    OutlinedTextField(title.value, { title.value = it }, label = { Text("Title") })
                }
            }
        }
        compose.onNodeWithText("Title").performTextInput("Private title from desktop A")

        // Keep A's Bundle, then simulate startup pairing B before A's slot is restored.
        identity = "desktop-b"
        restoration.emulateSavedInstanceStateRestore()

        compose.onNodeWithText("Private title from desktop A").assertDoesNotExist()
        compose.onNodeWithText("Title").assertExists()
    }

    @Test fun dashboardOpensTheSelectedMeshAgents() {
        val mesh = Json.parseToJsonElement("{\"id\":2,\"name\":\"Test mesh\",\"path\":\"/repo\"}").obj()
        val ready = Json.parseToJsonElement("{\"id\":3,\"mesh_id\":2,\"name\":\"Ready agent\",\"branch\":\"main\",\"status\":\"ready\"}").obj()
        val waiting = Json.parseToJsonElement("{\"id\":4,\"mesh_id\":2,\"name\":\"Waiting agent\",\"branch\":\"task\",\"status\":\"awaiting_input\"}").obj()
        val other = Json.parseToJsonElement("{\"id\":5,\"mesh_id\":9,\"name\":\"Other mesh agent\",\"branch\":\"main\",\"status\":\"ready\"}").obj()
        var opened = 0L
        compose.setContent { BuildmeshTheme { Dashboard(RemoteState(nodes = listOf(ready, waiting, other), meshes = listOf(mesh)), 2, {}, { opened = it }, { _, _ -> }, { _, _ -> }) } }
        compose.onNodeWithText("Ready agent").assertIsDisplayed()
        compose.onNodeWithText("Other mesh agent").assertDoesNotExist()
        compose.onNodeWithText("Search agents or branches").assertDoesNotExist()
        compose.onNodeWithText("Waiting agent").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(4L, opened) }
    }

    @Test fun encryptedSessionRestoresAndForgetRemovesIt() {
        val store = SessionStore(compose.activity)
        store.clear()
        val session = DeviceSession("https://desktop:1992", byteArrayOf(1, 2, 3), "bm_session=private; Path=/; HttpOnly; Secure")
        try {
            store.save(session)
            val bytes = compose.activity.filesDir.resolve("device-session").readBytes()
            assertFalse(bytes.toString(Charsets.UTF_8).contains("private"))
            assertEquals(session.origin, store.read()!!.origin)
            assertEquals(session.cookie, store.read()!!.cookie)
            assertArrayEquals(session.root, store.read()!!.root)
            store.clear()
            assertNull(store.read())
        } finally { store.clear() }
    }
}
