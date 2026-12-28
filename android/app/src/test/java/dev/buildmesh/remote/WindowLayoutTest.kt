package dev.buildmesh.remote

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WindowLayoutTest {
    @Test fun anUprightPhoneIsNeitherWideNorShort() {
        val phone = windowLayout(360.dp, 780.dp)
        assertFalse(phone.wide || phone.short || phone.listBeside)
    }

    @Test fun aSidewaysPhoneIsWideAndShortAndKeepsOnePane() {
        val sideways = windowLayout(915.dp, 412.dp)
        assertTrue(sideways.wide && sideways.short)
        assertFalse(sideways.listBeside)
    }

    @Test fun theListStaysBesideAnAgentFrom840Dp() {
        assertFalse(windowLayout(839.dp, 700.dp).listBeside)
        assertTrue(windowLayout(840.dp, 700.dp).listBeside)
    }

    @Test fun aHalfOpenedFoldSplitsTheWindowAtItsHinge() {
        val hinge = Hinge(330.dp, 344.dp)
        val fold = windowLayout(673.dp, 841.dp, hinge)
        assertTrue(fold.listBeside)
        assertEquals(250.dp, fold.leadingPane(340.dp, before = NavigationRailWidth))
        assertEquals(14.dp, fold.paneGap(1.dp))
        val inset = windowLayout(673.dp, 841.dp, hinge, start = 24.dp)
        assertEquals(226.dp, inset.leadingPane(340.dp, before = NavigationRailWidth))
    }

    @Test fun aRightToLeftWindowMeasuresTheHingeFromItsLeadingEdge() {
        assertEquals(Hinge(329.dp, 343.dp), Hinge(330.dp, 344.dp).mirrored(673.dp))
    }

    @Test fun aFailedTerminalReadIsNotAnEmptyTerminal() {
        assertNull(terminalText("null"))
        assertNull(terminalText(null))
        assertEquals("", terminalText("\"\""))
        assertEquals("one\ntwo", terminalText("\"one\\ntwo\""))
    }

    @Test fun aHingeThatLeavesNoRoomForAPaneIsIgnored() {
        val offCentre = windowLayout(673.dp, 841.dp, Hinge(200.dp, 214.dp))
        assertNull(offCentre.hinge)
        assertFalse(offCentre.listBeside)
        assertEquals(340.dp, offCentre.leadingPane(340.dp, before = NavigationRailWidth))
        assertEquals(1.dp, offCentre.paneGap(1.dp))
    }
}
