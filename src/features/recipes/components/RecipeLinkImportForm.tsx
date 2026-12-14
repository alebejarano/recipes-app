import { router } from 'expo-router'
import React, { useEffect, useRef, useState } from 'react'
import { Keyboard, Text, TextInput, View } from 'react-native'

import Button from '@/components/Button'
import { useAuth } from '@/features/auth/context/AuthContext'
import {
    createRecipeExtraction,
    isRecipeExtractionConfigured,
    RecipeExtractionRequestError,
} from '@/features/recipes/api/recipeExtractionsRepo'
import { getRecipeLinkSubmission, normalizeRecipeLink } from '@/features/recipes/utils/recipeLinkImport'
import { useStorageStrategy } from '@/features/storage/context/StorageStrategyContext'
import { useTranslation } from '@/localization'
import { createThemedStyles } from '@/styles/createStyles'

type RecipeLinkImportFormProps = {
    onRequirePremium: () => void
    onImportFile: () => void
}

export default function RecipeLinkImportForm({ onRequirePremium, onImportFile }: RecipeLinkImportFormProps) {
    const { t } = useTranslation()
    const { user } = useAuth()
    const { isPremium, isLoaded } = useStorageStrategy()
    const [url, setUrl] = useState('')
    const [isSubmitting, setIsSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const inFlight = useRef(false)
    const mounted = useRef(true)
    const canScan = isPremium && Boolean(user)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const submit = async () => {
        if (inFlight.current || !isLoaded) return
        if (!canScan || !user) {
            onRequirePremium()
            return
        }
        const sourceUrl = normalizeRecipeLink(url)
        if (!sourceUrl) {
            setError(t('recipes.extraction.invalidLink'))
            return
        }
        if (!isRecipeExtractionConfigured()) {
            setError(t('recipes.extraction.linkUnavailable'))
            return
        }
        inFlight.current = true
        Keyboard.dismiss()
        setIsSubmitting(true)
        setError(null)
        try {
            const submission = await getRecipeLinkSubmission(user.id, sourceUrl)
            const extraction = await createRecipeExtraction(submission)
            if (!extraction) throw new Error(t('recipes.documentDetail.extractionUnavailableBody'))
            if (mounted.current) router.push({ pathname: '/(auth)/recipes/extractions/[id]', params: { id: extraction.id } })
        } catch (failure) {
            if (!mounted.current) return
            if (failure instanceof RecipeExtractionRequestError && failure.status === 403) onRequirePremium()
            else setError(failure instanceof RecipeExtractionRequestError && failure.status === 429
                ? t(failure.code === 'monthly_credit_limit_reached' ? 'recipes.extraction.failureMonthlyCreditLimit' : 'recipes.extraction.requestLimit')
                : t('recipes.extraction.linkRequestFailed'))
        } finally {
            inFlight.current = false
            if (mounted.current) setIsSubmitting(false)
        }
    }

    return (
        <View style={styles.container}>
            <Text style={styles.label}>{t('recipes.extraction.linkLabel')}</Text>
            <TextInput
                accessibilityLabel={t('recipes.extraction.linkLabel')}
                value={url}
                onChangeText={(value) => { setUrl(value); setError(null) }}
                placeholder="https://…"
                placeholderTextColor={styles.helper.color}
                style={[styles.input, error ? styles.inputError : null]}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="url"
                keyboardType="url"
                maxLength={2048}
                editable={isLoaded && canScan && !isSubmitting}
                accessibilityState={{ disabled: !isLoaded || !canScan || isSubmitting }}
                returnKeyType="go"
                onSubmitEditing={() => void submit()}
            />
            <Text style={styles.helper}>{t(canScan ? 'recipes.extraction.linkHelp' : 'recipes.extraction.linkPremiumHelp')}</Text>
            {canScan ? <Text style={styles.helper}>{t('recipes.extraction.linkCreditNote')}</Text> : null}
            {error ? <Text selectable accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
            <Button
                onPress={() => void submit()}
                loading={isSubmitting || !isLoaded}
                loadingLabel={t(isLoaded ? 'recipes.extraction.startingScan' : 'recipes.extraction.checkingPlan')}
                disabled={canScan && !url.trim()}
                variant={canScan ? 'primary' : 'premium'}
            >
                {t(canScan ? 'recipes.extraction.scanRecipe' : 'recipes.extraction.unlockUrlScan')}
            </Button>
            <Button variant="ghost" onPress={onImportFile} disabled={isSubmitting}>
                {t('recipes.extraction.scanFileInstead')}
            </Button>
        </View>
    )
}

const styles = createThemedStyles((theme) => ({
    container: { gap: theme.spacing.md },
    label: { ...theme.textVariants.labelSmall, color: theme.colors.foreground },
    input: { ...theme.textVariants.body, color: theme.colors.foreground, borderColor: theme.colors.border, borderWidth: 1,
        borderRadius: theme.radii.lg, padding: theme.spacing.md, minHeight: 48 },
    helper: { ...theme.textVariants.body, color: theme.colors.mutedForeground },
    error: { ...theme.textVariants.body, color: theme.colors.destructive },
    inputError: { borderColor: theme.colors.destructive },
}))
