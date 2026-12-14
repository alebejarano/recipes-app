import { router } from 'expo-router'
import React, { useEffect, useRef, useState } from 'react'
import { Text, TextInput, View } from 'react-native'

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

export default function RecipeLinkImportForm({ onRequirePremium }: { onRequirePremium: () => void }) {
    const { t } = useTranslation()
    const { user } = useAuth()
    const { isPremium } = useStorageStrategy()
    const [url, setUrl] = useState('')
    const [isSubmitting, setIsSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const inFlight = useRef(false)
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const submit = async () => {
        if (inFlight.current) return
        if (!isPremium || !user) {
            onRequirePremium()
            return
        }
        const sourceUrl = normalizeRecipeLink(url)
        if (!sourceUrl) {
            setError(t('recipes.extraction.invalidLink'))
            return
        }
        if (!isRecipeExtractionConfigured()) {
            setError(t('recipes.documentDetail.extractionUnavailableBody'))
            return
        }
        inFlight.current = true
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
                style={styles.input}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                maxLength={2048}
                editable={!isSubmitting}
                returnKeyType="go"
                onSubmitEditing={() => void submit()}
            />
            <Text style={styles.helper}>{t('recipes.extraction.linkHelp')}</Text>
            {error ? <Text selectable accessibilityRole="alert" style={styles.helper}>{error}</Text> : null}
            <Button
                onPress={() => void submit()}
                loading={isSubmitting}
                disabled={isSubmitting}
                variant={isPremium ? 'primary' : 'premium'}
            >
                {t(isPremium ? 'recipes.documentDetail.extractRecipe' : 'recipes.documentDetail.unlockRecipeExtraction')}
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
}))
