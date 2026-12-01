import { useLocalSearchParams } from 'expo-router';
import { PropertiesScreen } from '../../components/properties-screen';
import { toPropertyFilters } from '../../lib/saved-searches';

/** A saved search, run: the same search screen, opened with the saved filters. */
export default function SavedSearchRunScreen() {
  const params = useLocalSearchParams<Record<string, string>>();
  return <PropertiesScreen initial={toPropertyFilters(params)} />;
}
