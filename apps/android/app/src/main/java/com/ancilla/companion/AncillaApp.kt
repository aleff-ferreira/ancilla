package com.ancilla.companion

import android.app.Application
import com.ancilla.companion.ui.CompanionContainer

class AncillaApp : Application() {
    @Volatile
    private var initialized = false

    val container: CompanionContainer by lazy(LazyThreadSafetyMode.SYNCHRONIZED) {
        CompanionContainer(this).also { initialized = true }
    }

    fun peekContainerOrNull(): CompanionContainer? = if (initialized) container else null

    override fun onCreate() {
        super.onCreate()
    }

    override fun onTerminate() {
        if (initialized) {
            container.close()
        }
        super.onTerminate()
    }
}
