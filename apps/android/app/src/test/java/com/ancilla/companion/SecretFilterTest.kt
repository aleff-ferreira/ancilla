package com.ancilla.companion

import com.ancilla.companion.core.assistant.SecretFilter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SecretFilterTest {

    @Test
    fun `detects all credential shapes`() {
        assertEquals("private key", SecretFilter.looksSecret("-----BEGIN OPENSSH PRIVATE KEY-----"))
        assertEquals("cloud access key", SecretFilter.looksSecret("key AKIAIOSFODNN7EXAMPLE"))
        assertEquals("access token", SecretFilter.looksSecret("ghp_1234567890abcdefghijklmnopqrstuvwxyz"))
        assertEquals("api key", SecretFilter.looksSecret("sk-proj-1234567890abcdef123456"))
        assertEquals("chat token", SecretFilter.looksSecret("xoxb-1234567890-abcdef1234"))
        assertEquals("api key", SecretFilter.looksSecret("AIzaSyDummyGoogleApiKey1234567890abcd"))
        assertEquals("payment key", SecretFilter.looksSecret("sk_live_1234567890abcdef12"))
        assertEquals("signed token", SecretFilter.looksSecret("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123"))
        assertEquals("bearer token", SecretFilter.looksSecret("Bearer abcdefghijklmnopqrstuvwxyz1234"))
        assertEquals("connection string", SecretFilter.looksSecret("postgres://admin:superpass1@db.example.com/prod"))
        assertEquals("national id", SecretFilter.looksSecret("SSN 123-45-6789"))
        assertEquals("national id", SecretFilter.looksSecret("CPF 123.456.789-01"))
        assertEquals("company id", SecretFilter.looksSecret("CNPJ 12.345.678/0001-90"))
    }

    @Test
    fun `detects passwords pins key-value secrets Luhn cards IBAN and high entropy`() {
        assertEquals("password", SecretFilter.looksSecret("the password is hunter2!"))
        assertNull(SecretFilter.looksSecret("the password is required"))
        assertEquals("password", SecretFilter.looksSecret("my password hunter2"))
        assertEquals("pin", SecretFilter.looksSecret("my pin is 4912"))
        assertEquals("secret key", SecretFilter.looksSecret("api_key = Ab3_9xK2mP7qR8z!"))
        assertEquals("card number", SecretFilter.looksSecret("card 4532 0151 1283 0366"))
        assertNull(SecretFilter.looksSecret("order 4532 0151 1283 0367"))
        assertEquals("bank account", SecretFilter.looksSecret("IBAN DE89 3704 0044 0532 0130 00"))
        assertEquals("secret string", SecretFilter.looksSecret("tok=A9z!_not_used_but_here: Q8mK2pL9xR4vN7bW3cZ6yF1jH5dG0s=="))
    }

    @Test
    fun `allows git commit hashes and file paths`() {
        assertNull(SecretFilter.looksSecret("Commit 2652971f23fa4e65e0218246131c5358778a7864"))
        assertNull(SecretFilter.looksSecret("Path apps/android/app/src/main/java/com/ancilla/companion"))
        assertNull(SecretFilter.looksSecret("Galaxy A55 5G SM-A556E runs Android 15"))
    }
}
