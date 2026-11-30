'use client';

import { useTranslations } from 'next-intl';
import { ArrowLeft, SearchX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';
import { Link } from '@/i18n/tenant-navigation';

export default function DashboardNotFound() {
  const t = useTranslations('notFoundPage');

  return (
    <div className="flex items-center justify-center min-h-[60vh]" data-testid="not-found">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-muted">
            <SearchX className="h-7 w-7 text-muted-foreground" />
          </div>
          <CardTitle className="text-xl">{t('title')}</CardTitle>
          <CardDescription className="text-base">{t('description')}</CardDescription>
        </CardHeader>
        <CardFooter className="flex justify-center">
          <Button variant="outline" asChild>
            <Link href="/home">
              <ArrowLeft className="mr-2 h-4 w-4" />
              {t('backHome')}
            </Link>
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
