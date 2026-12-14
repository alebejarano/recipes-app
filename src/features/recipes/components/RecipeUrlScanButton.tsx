import { Feather } from '@expo/vector-icons'
import React from 'react'

import Button from '@/components/Button'
import { useTranslation } from '@/localization'
import { createThemedStyles } from '@/styles/createStyles'

type RecipeUrlScanButtonProps = {
    isPremium: boolean
    isReady?: boolean
    onPress: () => void
}

export default function RecipeUrlScanButton({ isPremium, isReady = true, onPress }: RecipeUrlScanButtonProps) {
    const { t } = useTranslation()

    return (
        <Button
            variant={isReady && !isPremium ? 'premium' : 'secondary'}
            size="lg"
            loading={!isReady}
            loadingLabel={t('recipes.extraction.checkingPlan')}
            onPress={onPress}
            icon={<Feather name={isPremium ? 'link' : 'lock'} size={18} style={isPremium ? styles.link : styles.lock} />}
        >
            {t(isPremium ? 'recipes.extraction.scanUrl' : 'recipes.extraction.unlockUrlScan')}
        </Button>
    )
}

const styles = createThemedStyles((theme) => ({
    link: { color: theme.colors.foreground },
    lock: { color: theme.colors.accentForeground },
}))
