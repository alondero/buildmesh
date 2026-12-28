package dev.buildmesh.remote

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Rule
import org.junit.Test

class TerminalMenuTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun openCopySheet(read: String?) {
        val tools = TerminalTools().apply { readText = { onText -> onText(read) } }
        compose.setContent { BuildmeshTheme { TerminalMenu(tools) } }
        compose.onNodeWithContentDescription("Terminal options").performClick()
        compose.onNodeWithText("Copy text…").performClick()
    }

    @Test fun aFailedReadIsNotShownAsAnEmptyTerminal() {
        openCopySheet(null)
        compose.onNodeWithText("could not be read", substring = true).assertIsDisplayed()
        compose.onNodeWithText("The terminal has no text yet.").assertDoesNotExist()
        compose.onNodeWithText("Copy all").assertIsNotEnabled()
    }

    @Test fun anEmptyTerminalSaysItHasNoText() {
        openCopySheet("")
        compose.onNodeWithText("The terminal has no text yet.").assertIsDisplayed()
    }

    @Test fun theTerminalTextCanBeCopied() {
        openCopySheet("npm run verify")
        compose.onNodeWithText("npm run verify").assertIsDisplayed()
        compose.onNodeWithText("Copy all").assertIsEnabled()
    }
}
