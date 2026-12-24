'use client';

import { useState, useEffect } from 'react';

import CustomCursor from '@/app/components/CustomCursor';
import Footer from '@/app/components/Footer';
import { filterVisibleDoctors } from '@/lib/doctorVisibility';

// Hook imports
import { useVoiceToText } from '@/app/hooks/useVoiceToText';
import { useLanguage } from '@/app/contexts/LanguageContext';
import { useNameTransliteration } from '@/app/hooks/useNameTransliteration';

// Custom Landing components
import LandingNavbar from '@/app/components/landing/LandingNavbar';
import HeroSection from '@/app/components/landing/HeroSection';
import EndorsementSection from '@/app/components/landing/EndorsementSection';
import AIResultsPanel from '@/app/components/landing/AIResultsPanel';
import FeaturesGrid from '@/app/components/landing/FeaturesGrid';
import SyncedCareSection from '@/app/components/landing/SyncedCareSection';
import ComparisonTable from '@/app/components/landing/ComparisonTable';
import FAQAccordion from '@/app/components/landing/FAQAccordion';
import CTABand from '@/app/components/landing/CTABand';

interface DoctorRecommendation {
  name: string;
  specialization: string;
  experience: number;
  fee: number;
  location: string;
  clinicLocation?: { latitude: number; longitude: number; label: string } | null;
  clinicAddress?: string | null;
  // AURASUTRA-REVIEWS:ai_search_real_rating
  // Was `rating: number` (a fresh 4.5-5.0 random per request). The API now
  // sends the real trigger-maintained aggregate, null until reviewed.
  avgRating: number | null;
  totalReviews: number;
  matchScore: number;
  reason: string;
  did?: string;
  profileImageUrl?: string;
}

interface DoctorWithTranslation extends DoctorRecommendation {
  displayName?: string;
}

function LandingOrchestrator() {
  const { translate } = useLanguage();
  const { transliterateName } = useNameTransliteration();
  const [symptoms, setSymptoms] = useState('');
  const [location, setLocation] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [doctors, setDoctors] = useState<DoctorWithTranslation[]>([]);

  const { isRecording, isTranscribing, transcript, isSupported, startRecording, stopRecording, resetTranscript } = useVoiceToText();

  useEffect(() => {
    if (transcript) setSymptoms(transcript);
  }, [transcript]);

  const handleVoiceToggle = () => {
    if (isRecording) { 
      stopRecording(); 
    } else { 
      resetTranscript(); 
      setSymptoms(''); 
      startRecording(); 
    }
  };

  // Auto-trigger search when voice recording + /api/speech-to-text completes
  useEffect(() => {
    if (!isRecording && transcript.trim().length > 0) {
      handleAISearch(transcript);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRecording, transcript]);

  const handleAISearch = async (query = symptoms, loc = location) => {
    const searchQuery = query.trim();
    const searchLocation = loc.trim();
    if (!searchQuery && !searchLocation) return;
    setIsSearching(true);
    try {
      const response = await fetch('/api/ai-doctor-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symptoms: searchQuery, location: searchLocation }),
      });
      const data = await response.json();
      if (data.success && data.doctors?.length > 0) {
        const visibleDoctors = filterVisibleDoctors<DoctorRecommendation>(data.doctors);
        if (visibleDoctors.length === 0) {
          translate('No doctors found. Please try describing your symptoms in more detail.').then(msg => alert(msg));
          return;
        }
        try {
          const doctorsWithNames = await Promise.all(
            visibleDoctors.map(async (doc: DoctorRecommendation) => {
              const displayName = await transliterateName(doc.name);
              return { ...doc, displayName };
            })
          );
          setDoctors(doctorsWithNames);
        } catch {
          setDoctors(visibleDoctors);
        }
        setTimeout(() => {
          document.getElementById('ai-results')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      } else if (data.success && data.doctors?.length === 0) {
        translate('No doctors found. Please try describing your symptoms in more detail.').then(msg => alert(msg));
      } else if (data.error) {
        translate(data.error).then(msg => alert(msg));
      }
    } catch {
      translate('Failed to search for doctors. Please try again.').then(msg => alert(msg));
    } finally {
      setIsSearching(false);
    }
  };

  // Render landing immediately without waiting for Clerk client hydration (FCP/LCP optimization).

  return (
    <div className="min-h-screen overflow-x-clip custom-cursor-active bg-surface landing-page-wrapper">
      <CustomCursor />

      {/* 1. Navbar */}
      <LandingNavbar />

      {/* 2. Hero Section */}
      <HeroSection 
        symptoms={symptoms}
        setSymptoms={setSymptoms}
        location={location}
        setLocation={setLocation}
        isSearching={isSearching || isTranscribing}
        isRecording={isRecording}
        isSupported={isSupported}
        handleVoiceToggle={handleVoiceToggle}
        handleAISearch={handleAISearch}
      />

      {/* 4. AI Results Panel (conditionally loaded below hero) */}
      <AIResultsPanel 
        doctors={doctors}
        isSearching={isSearching}
        onClear={() => { setDoctors([]); setSymptoms(''); resetTranscript(); }}
        isAuthenticated={false}
      />

      {/* 5. University Endorsements */}
      <EndorsementSection />

      {/* 9. Core Tech Capabilities Comparison Grid */}
      <FeaturesGrid />

      {/* 9b. Synced Care Hub Section */}
      <SyncedCareSection />

      {/* 10. Competitor Analysis Feature Matrix */}
      <ComparisonTable />

      {/* 13. FAQ Interactive Accordion */}
      <FAQAccordion />

      {/* 14. Action-driven bottom CTABand */}
      <CTABand isAuthenticated={false} />

      {/* 15. Standardized Footer */}
      <Footer />
    </div>
  );
}

export default function HomePage() {
  return <LandingOrchestrator />;
}
